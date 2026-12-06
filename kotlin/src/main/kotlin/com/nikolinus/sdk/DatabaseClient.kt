package com.nikolinus.sdk

import com.google.gson.JsonParser
import com.google.gson.reflect.TypeToken
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.net.URLEncoder
import kotlin.math.min

object FieldValue {
    fun serverTimestamp(): Map<String, Any> = mapOf("\$op" to "serverTimestamp")
    fun increment(value: Number): Map<String, Any> = mapOf("\$op" to "increment", "value" to value)
    fun arrayUnion(vararg values: Any?): Map<String, Any> = mapOf("\$op" to "arrayUnion", "values" to values.toList())
    fun arrayRemove(vararg values: Any?): Map<String, Any> = mapOf("\$op" to "arrayRemove", "values" to values.toList())
    fun delete(): Map<String, Any> = mapOf("\$op" to "delete")
}

data class DocSnapshot(
    val id: String,
    val data: Map<String, Any?>,
    val createdAt: String,
    val updatedAt: String
) {
    fun getString(key: String): String? = data[key] as? String
    fun getLong(key: String): Long? = (data[key] as? Number)?.toLong()
    fun getDouble(key: String): Double? = (data[key] as? Number)?.toDouble()
    fun getBoolean(key: String): Boolean? = data[key] as? Boolean
    @Suppress("UNCHECKED_CAST")
    fun getList(key: String): List<Any?>? = data[key] as? List<Any?>
    @Suppress("UNCHECKED_CAST")
    fun getMap(key: String): Map<String, Any?>? = data[key] as? Map<String, Any?>
    fun <T> toObject(clazz: Class<T>): T = Http.gson.fromJson(Http.gson.toJsonTree(data), clazz)
}

internal data class QuerySpec(
    val collection: String,
    val id: String? = null,
    val where: List<List<Any?>> = emptyList(),
    val orderBy: List<List<String>> = emptyList(),
    val limit: Int? = null,
    val limitToLast: Boolean = false,
    val offset: Int? = null,
    val startAfter: List<Any?>? = null,
    val startAt: List<Any?>? = null,
    val endBefore: List<Any?>? = null,
    val endAt: List<Any?>? = null
)

class DatabaseClient(
    private val baseUrl: String,
    private val auth: AuthClient? = null,
    private val extraHeaders: Map<String, String> = emptyMap()
) {
    private val mapType = object : TypeToken<Map<String, Any?>>() {}.type
    private val listType = object : TypeToken<List<Map<String, Any?>>>() {}.type

    internal suspend fun headers(): Map<String, String> = buildMap {
        put("content-type", "application/json")
        putAll(extraHeaders)
        auth?.token()?.let { put("authorization", "Bearer $it") }
    }

    internal fun encodePath(p: String): String =
        p.split("/").joinToString("/") { URLEncoder.encode(it, "UTF-8").replace("+", "%20") }

    internal fun toDoc(raw: Map<String, Any?>): DocSnapshot = DocSnapshot(
        id = raw["id"] as String,
        data = raw,
        createdAt = raw["created_at"] as? String ?: "",
        updatedAt = raw["updated_at"] as? String ?: ""
    )

    internal suspend fun requestDoc(path: String, method: String = "GET", body: Any? = null): DocSnapshot {
        val text = Http.request("${baseUrl.trimEnd('/')}$path", method, body, headers())
        return toDoc(Http.gson.fromJson(text, mapType))
    }

    internal suspend fun requestDocs(path: String, body: Any): List<DocSnapshot> {
        val text = Http.request("${baseUrl.trimEnd('/')}$path", "POST", body, headers())
        val list: List<Map<String, Any?>> = Http.gson.fromJson(text, listType)
        return list.map(::toDoc)
    }

    internal suspend fun requestJson(path: String, method: String = "POST", body: Any? = null): String =
        Http.request(requestUrl(path), method, body, headers())

    internal fun requestUrl(path: String): String = "${baseUrl.trimEnd('/')}$path"

    fun collection(name: String): CollectionRef = CollectionRef(this, QuerySpec(collection = name))

    fun presence(channel: String): PresenceRef = PresenceRef(this, channel)

    fun batch(): WriteBatch = WriteBatch(this)

    suspend fun <T> runTransaction(retries: Int = 5, block: suspend (Transaction) -> T): T {
        repeat(retries) { attempt ->
            val tx = Transaction(this)
            val result = block(tx)
            try {
                tx.commit()
                return result
            } catch (e: NikolinusException) {
                if (e.status != 409 || attempt == retries - 1) throw e
            }
        }
        throw NikolinusException(409, "tx_failed")
    }

    internal fun watch(spec: QuerySpec, onError: ((Throwable) -> Unit)? = null): Flow<List<DocSnapshot>> = callbackFlow {
        val docs = LinkedHashMap<String, DocSnapshot>()
        val activeCall = java.util.concurrent.atomic.AtomicReference<okhttp3.Call?>(null)
        val job = launch(Dispatchers.IO) {
            var waitMs = 1000L
            while (isActive) {
                try {
                    val hdrs = headers()
                    val body = Http.gson.toJson(spec).toRequestBody(Http.JSON_MEDIA)
                    val req = Request.Builder().url("${baseUrl.trimEnd('/')}/watch").post(body).apply {
                        hdrs.forEach { (k, v) -> header(k, v) }
                        header("accept-encoding", "identity")
                    }.build()
                    val call = Http.client.newCall(req)
                    activeCall.set(call)
                    call.execute().use { res ->
                        if (!res.isSuccessful || res.body == null) throw NikolinusException(res.code, res.message)
                        waitMs = 1000L
                        val source = res.body!!.source()
                        var ev = ""
                        val data = StringBuilder()
                        while (isActive) {
                            val line = source.readUtf8Line() ?: break
                            when {
                                line.startsWith("event:") -> ev = line.removePrefix("event:").trim()
                                line.startsWith("data:") -> data.append(line.removePrefix("data:").trimStart())
                                line.isEmpty() -> {
                                    val payload = data.toString()
                                    data.clear()
                                    when (ev) {
                                        "init" -> {
                                            docs.clear()
                                            val list: List<Map<String, Any?>> = Http.gson.fromJson(payload, listType)
                                            list.map(::toDoc).forEach { docs[it.id] = it }
                                            trySend(docs.values.toList())
                                        }
                                        "upsert" -> {
                                            val doc = toDoc(Http.gson.fromJson(payload, mapType))
                                            docs[doc.id] = doc
                                            trySend(docs.values.toList())
                                        }
                                        "remove" -> {
                                            val id = JsonParser.parseString(payload).asJsonObject.get("id").asString
                                            docs.remove(id)
                                            trySend(docs.values.toList())
                                        }
                                    }
                                    ev = ""
                                }
                            }
                        }
                    }
                } catch (e: Throwable) {
                    if (!isActive) break
                    onError?.invoke(e)
                    delay(waitMs)
                    waitMs = min(waitMs * 2, 30_000L)
                }
            }
        }
        awaitClose {
            activeCall.get()?.cancel()
            job.cancel()
        }
    }
}

open class QueryRef internal constructor(
    protected val db: DatabaseClient,
    internal val spec: QuerySpec
) {
    private fun where(field: String, op: String, value: Any?): QueryRef =
        QueryRef(db, spec.copy(where = spec.where + listOf(listOf(field, op, value))))

    fun whereEqualTo(field: String, value: Any?) = where(field, "==", value)
    fun whereNotEqualTo(field: String, value: Any?) = where(field, "!=", value)
    fun whereLessThan(field: String, value: Any) = where(field, "<", value)
    fun whereLessThanOrEqualTo(field: String, value: Any) = where(field, "<=", value)
    fun whereGreaterThan(field: String, value: Any) = where(field, ">", value)
    fun whereGreaterThanOrEqualTo(field: String, value: Any) = where(field, ">=", value)
    fun whereIn(field: String, values: List<Any?>) = where(field, "in", values)
    fun whereNotIn(field: String, values: List<Any?>) = where(field, "not-in", values)
    fun whereArrayContains(field: String, value: Any?) = where(field, "array-contains", value)
    fun whereArrayContainsAny(field: String, values: List<Any?>) = where(field, "array-contains-any", values)

    fun orderBy(field: String, descending: Boolean = false): QueryRef =
        QueryRef(db, spec.copy(orderBy = spec.orderBy + listOf(listOf(field, if (descending) "desc" else "asc"))))

    fun limit(n: Int): QueryRef = QueryRef(db, spec.copy(limit = n, limitToLast = false))
    fun limitToLast(n: Int): QueryRef = QueryRef(db, spec.copy(limit = n, limitToLast = true))
    fun offset(n: Int): QueryRef = QueryRef(db, spec.copy(offset = n))
    fun startAfter(vararg values: Any?): QueryRef = QueryRef(db, spec.copy(startAfter = values.toList()))
    fun startAt(vararg values: Any?): QueryRef = QueryRef(db, spec.copy(startAt = values.toList()))
    fun endBefore(vararg values: Any?): QueryRef = QueryRef(db, spec.copy(endBefore = values.toList()))
    fun endAt(vararg values: Any?): QueryRef = QueryRef(db, spec.copy(endAt = values.toList()))

    suspend fun get(): List<DocSnapshot> = db.requestDocs("/query", spec)

    suspend fun count(): Int {
        val text = db.requestJson("/count", "POST", spec)
        return JsonParser.parseString(text).asJsonObject.get("count").asInt
    }

    fun onSnapshot(onError: ((Throwable) -> Unit)? = null): Flow<List<DocSnapshot>> = db.watch(spec, onError)
}

class CollectionRef internal constructor(db: DatabaseClient, spec: QuerySpec) : QueryRef(db, spec) {
    suspend fun add(data: Map<String, Any?>): DocSnapshot =
        db.requestDoc("/doc/${db.encodePath(spec.collection)}", "POST", data)

    fun doc(id: String): DocRef = DocRef(db, spec.collection, id)
}

class DocRef internal constructor(
    private val db: DatabaseClient,
    val collection: String,
    val id: String
) {
    private val path: String get() = "/doc/${db.encodePath(collection)}/${db.encodePath(id)}"

    fun collection(name: String): CollectionRef = CollectionRef(db, QuerySpec(collection = "$collection/$id/$name"))

    suspend fun get(): DocSnapshot? = try {
        db.requestDoc(path)
    } catch (e: NikolinusException) {
        if (e.status == 404) null else throw e
    }

    suspend fun set(data: Map<String, Any?>, merge: Boolean = false): DocSnapshot =
        db.requestDoc(path, if (merge) "PATCH" else "PUT", data)

    suspend fun update(data: Map<String, Any?>): DocSnapshot =
        db.requestDoc(path, "PATCH", data)

    suspend fun delete() {
        db.requestJson(path, "DELETE")
    }

    fun onSnapshot(onError: ((Throwable) -> Unit)? = null): Flow<DocSnapshot?> =
        db.watch(QuerySpec(collection = collection, id = id), onError).map { it.firstOrNull() }
}

internal data class BatchOp(
    val type: String,
    val collection: String,
    val id: String,
    val data: Map<String, Any?>? = null,
    val merge: Boolean? = null,
    val precondition: Map<String, Any?>? = null
)

open class WriteBatch internal constructor(protected val db: DatabaseClient) {
    internal val ops = mutableListOf<BatchOp>()

    fun set(ref: DocRef, data: Map<String, Any?>, merge: Boolean = false): WriteBatch {
        ops += BatchOp("set", ref.collection, ref.id, data, merge)
        return this
    }

    fun update(ref: DocRef, data: Map<String, Any?>): WriteBatch {
        ops += BatchOp("update", ref.collection, ref.id, data)
        return this
    }

    fun delete(ref: DocRef): WriteBatch {
        ops += BatchOp("delete", ref.collection, ref.id)
        return this
    }

    open suspend fun commit() {
        db.requestJson("/batch", "POST", mapOf("ops" to ops))
    }
}

class Transaction internal constructor(db: DatabaseClient) : WriteBatch(db) {
    private val seen = mutableMapOf<String, Map<String, Any?>>()

    suspend fun get(ref: DocRef): DocSnapshot? {
        val doc = ref.get()
        seen["${ref.collection}/${ref.id}"] = if (doc != null) {
            mapOf("exists" to true, "updated_at" to doc.updatedAt)
        } else {
            mapOf("exists" to false)
        }
        return doc
    }

    override suspend fun commit() {
        val withPre = ops.map { op ->
            val pre = seen["${op.collection}/${op.id}"]
            if (pre != null) op.copy(precondition = pre) else op
        }
        db.requestJson("/batch", "POST", mapOf("ops" to withPre))
    }
}

class PresenceRef internal constructor(
    private val db: DatabaseClient,
    val channel: String
) {
    private val presenceMapType = object : TypeToken<Map<String, Map<String, Any?>>>() {}.type
    private val upsertType = object : TypeToken<Map<String, Any?>>() {}.type

    suspend fun set(state: Map<String, Any?>, ttlMs: Long = 10_000L) {
        db.requestJson("/presence", "POST", mapOf("channel" to channel, "state" to state, "ttlMs" to ttlMs))
    }

    suspend fun clear() {
        db.requestJson("/presence", "POST", mapOf("channel" to channel, "state" to null))
    }

    suspend fun get(): Map<String, Map<String, Any?>> {
        val text = db.requestJson("/presence/${db.encodePath(channel)}", "GET")
        return Http.gson.fromJson(text, presenceMapType)
    }

    fun watch(onError: ((Throwable) -> Unit)? = null): Flow<Map<String, Map<String, Any?>>> = callbackFlow {
        val targetChannel = this@PresenceRef.channel
        val state = LinkedHashMap<String, Map<String, Any?>>()
        val activeCall = java.util.concurrent.atomic.AtomicReference<okhttp3.Call?>(null)
        val job = launch(Dispatchers.IO) {
            var waitMs = 1000L
            while (isActive) {
                try {
                    val hdrs = db.headers()
                    val body = Http.gson.toJson(mapOf("channel" to targetChannel)).toRequestBody(Http.JSON_MEDIA)
                    val req = Request.Builder().url(db.requestUrl("/presence/watch")).post(body).apply {
                        hdrs.forEach { (k, v) -> header(k, v) }
                        header("accept-encoding", "identity")
                    }.build()
                    val call = Http.client.newCall(req)
                    activeCall.set(call)
                    call.execute().use { res ->
                        if (!res.isSuccessful || res.body == null) throw NikolinusException(res.code, res.body?.string() ?: res.message)
                        waitMs = 1000L
                        val source = res.body!!.source()
                        var ev = ""
                        val data = StringBuilder()
                        while (isActive) {
                            val line = source.readUtf8Line() ?: break
                            when {
                                line.startsWith("event:") -> ev = line.removePrefix("event:").trim()
                                line.startsWith("data:") -> data.append(line.removePrefix("data:").trimStart())
                                line.isEmpty() -> {
                                    val payload = data.toString()
                                    data.clear()
                                    when (ev) {
                                        "init" -> {
                                            state.clear()
                                            val m: Map<String, Map<String, Any?>> = Http.gson.fromJson(payload, presenceMapType)
                                            state.putAll(m)
                                            trySend(state.toMap())
                                        }
                                        "upsert" -> {
                                            val u: Map<String, Any?> = Http.gson.fromJson(payload, upsertType)
                                            val uid = u["uid"] as String
                                            @Suppress("UNCHECKED_CAST")
                                            state[uid] = u["state"] as Map<String, Any?>
                                            trySend(state.toMap())
                                        }
                                        "remove" -> {
                                            val uid = JsonParser.parseString(payload).asJsonObject.get("uid").asString
                                            state.remove(uid)
                                            trySend(state.toMap())
                                        }
                                    }
                                    ev = ""
                                }
                            }
                        }
                    }
                } catch (e: Throwable) {
                    if (!isActive) break
                    onError?.invoke(e)
                    delay(waitMs)
                    waitMs = min(waitMs * 2, 30_000L)
                }
            }
        }
        awaitClose {
            activeCall.get()?.cancel()
            job.cancel()
        }
    }
}
