package com.nikolinus.sdk

import com.google.gson.Gson
import com.google.gson.JsonParser
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import java.util.concurrent.TimeUnit

class NikolinusException(val status: Int, override val message: String) : RuntimeException(message)

interface TokenStore {
    fun get(): String?
    fun set(value: String?)
}

class InMemoryTokenStore : TokenStore {
    @Volatile private var value: String? = null
    override fun get(): String? = value
    override fun set(value: String?) {
        this.value = value
    }
}

data class NikolinusConfig(
    val authUrl: String,
    val databaseUrl: String,
    val functionsUrl: String,
    val storageUrl: String,
    val extraHeaders: Map<String, String> = emptyMap(),
    val tokenStore: TokenStore = InMemoryTokenStore()
) {
    constructor(
        baseUrl: String,
        extraHeaders: Map<String, String> = emptyMap(),
        tokenStore: TokenStore = InMemoryTokenStore()
    ) : this(
        authUrl = "${baseUrl.trimEnd('/')}/authentication",
        databaseUrl = "${baseUrl.trimEnd('/')}/database",
        functionsUrl = "${baseUrl.trimEnd('/')}/functions",
        storageUrl = "${baseUrl.trimEnd('/')}/storage",
        extraHeaders = extraHeaders,
        tokenStore = tokenStore
    )
}

internal object Http {
    val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()
    val gson = Gson()
    val client: OkHttpClient = OkHttpClient.Builder()
        .dispatcher(okhttp3.Dispatcher().apply {
            maxRequests = 128
            maxRequestsPerHost = 64
        })
        .connectionPool(okhttp3.ConnectionPool(32, 5, TimeUnit.MINUTES))
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .writeTimeout(60, TimeUnit.SECONDS)
        .build()

    suspend fun request(
        url: String,
        method: String = "GET",
        body: Any? = null,
        headers: Map<String, String> = emptyMap(),
        rawBody: RequestBody? = null
    ): String = withContext(Dispatchers.IO) {
        val reqBody = rawBody ?: body?.let { gson.toJson(it).toRequestBody(JSON_MEDIA) }
        val builder = Request.Builder().url(url).method(method, reqBody)
        if (rawBody == null && body != null) builder.header("content-type", "application/json")
        headers.forEach { (k, v) -> builder.header(k, v) }
        client.newCall(builder.build()).execute().use { res ->
            val text = res.body?.string().orEmpty()
            if (!res.isSuccessful) {
                val err = runCatching {
                    JsonParser.parseString(text).asJsonObject.get("error")?.asString
                }.getOrNull() ?: res.message.ifEmpty { "HTTP ${res.code}" }
                throw NikolinusException(res.code, err)
            }
            text
        }
    }

    suspend fun requestBytes(url: String, headers: Map<String, String> = emptyMap()): ByteArray =
        withContext(Dispatchers.IO) {
            val builder = Request.Builder().url(url).get()
            headers.forEach { (k, v) -> builder.header(k, v) }
            client.newCall(builder.build()).execute().use { res ->
                if (!res.isSuccessful) throw NikolinusException(res.code, res.message)
                res.body?.bytes() ?: ByteArray(0)
            }
        }
}

class Nikolinus(val config: NikolinusConfig) {
    val auth = AuthClient(config.authUrl, config.tokenStore)
    val database = DatabaseClient(config.databaseUrl, auth, config.extraHeaders)
    val functions = FunctionsClient(config.functionsUrl, auth, config.extraHeaders)
    val storage = StorageClient(config.storageUrl, auth, config.extraHeaders)
}
