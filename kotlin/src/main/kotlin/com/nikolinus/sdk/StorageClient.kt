package com.nikolinus.sdk

import com.google.gson.annotations.SerializedName
import com.google.gson.reflect.TypeToken
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import java.net.URLEncoder

data class StorageMeta(
    val path: String,
    @SerializedName("content_type") val contentType: String,
    val size: Long,
    val etag: String,
    val metadata: Map<String, Any?> = emptyMap(),
    @SerializedName("created_at") val createdAt: String = "",
    @SerializedName("updated_at") val updatedAt: String = ""
)

class StorageClient(
    private val baseUrl: String,
    private val auth: AuthClient? = null,
    private val extraHeaders: Map<String, String> = emptyMap()
) {
    internal val listType = object : TypeToken<List<StorageMeta>>() {}.type

    internal suspend fun headers(extra: Map<String, String> = emptyMap()): Map<String, String> = buildMap {
        putAll(extraHeaders)
        auth?.token()?.let { put("authorization", "Bearer $it") }
        putAll(extra)
    }

    internal fun encodePath(p: String): String =
        p.trim('/').split("/").joinToString("/") { URLEncoder.encode(it, "UTF-8").replace("+", "%20") }

    internal fun url(path: String): String = "${baseUrl.trimEnd('/')}$path"

    fun ref(path: String): StorageRef = StorageRef(this, path.trim('/'))
}

class StorageRef internal constructor(
    private val storage: StorageClient,
    val path: String
) {
    suspend fun putBytes(bytes: ByteArray, contentType: String = "application/octet-stream"): StorageMeta {
        val body = bytes.toRequestBody(contentType.toMediaType())
        val text = Http.request(
            storage.url("/object/${storage.encodePath(path)}"),
            "PUT",
            headers = storage.headers(mapOf("content-type" to contentType)),
            rawBody = body
        )
        return Http.gson.fromJson(text, StorageMeta::class.java)
    }

    suspend fun getBytes(): ByteArray =
        Http.requestBytes(storage.url("/object/${storage.encodePath(path)}"), storage.headers())

    fun downloadUrl(): String = storage.url("/object/${storage.encodePath(path)}")

    suspend fun metadata(): StorageMeta {
        val text = Http.request(storage.url("/meta/${storage.encodePath(path)}"), "GET", headers = storage.headers())
        return Http.gson.fromJson(text, StorageMeta::class.java)
    }

    suspend fun delete() {
        Http.request(storage.url("/object/${storage.encodePath(path)}"), "DELETE", headers = storage.headers())
    }

    suspend fun list(limit: Int = 100, offset: Int = 0): List<StorageMeta> {
        val q = "prefix=${URLEncoder.encode(path, "UTF-8")}&limit=$limit&offset=$offset"
        val text = Http.request(storage.url("/list?$q"), "GET", headers = storage.headers())
        return Http.gson.fromJson(text, storage.listType)
    }
}
