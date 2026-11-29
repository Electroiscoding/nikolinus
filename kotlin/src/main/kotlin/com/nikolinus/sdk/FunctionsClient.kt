package com.nikolinus.sdk

import com.google.gson.JsonElement
import com.google.gson.JsonParser
import java.net.URLEncoder

class FunctionsClient(
    private val baseUrl: String,
    private val auth: AuthClient? = null,
    private val extraHeaders: Map<String, String> = emptyMap()
) {
    suspend fun call(name: String, data: Any? = null): JsonElement? {
        val headers = buildMap {
            put("content-type", "application/json")
            putAll(extraHeaders)
            auth?.token()?.let { put("authorization", "Bearer $it") }
        }
        val encoded = URLEncoder.encode(name, "UTF-8").replace("+", "%20")
        val text = Http.request("${baseUrl.trimEnd('/')}/call/$encoded", "POST", mapOf("data" to data), headers)
        return JsonParser.parseString(text).asJsonObject.get("data")
    }

    suspend fun <T> call(name: String, data: Any? = null, clazz: Class<T>): T =
        Http.gson.fromJson(call(name, data), clazz)
}
