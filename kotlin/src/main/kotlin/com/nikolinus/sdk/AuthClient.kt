package com.nikolinus.sdk

import com.google.gson.JsonParser
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.util.Base64

data class NikolinusUser(
    val id: String,
    val email: String? = null,
    val phoneNumber: String? = null,
    val emailVerified: Boolean = false,
    val isAnonymous: Boolean = false,
    val displayName: String? = null,
    val photoUrl: String? = null
)

data class AuthSession(
    val access: String,
    val refresh: String,
    val user: NikolinusUser
)

class AuthClient(
    private val baseUrl: String,
    private val store: TokenStore = InMemoryTokenStore()
) {
    private val mutex = Mutex()
    private val _currentUser = MutableStateFlow<NikolinusUser?>(null)
    val currentUser: StateFlow<NikolinusUser?> = _currentUser.asStateFlow()

    private var session: AuthSession? = store.get()?.let {
        runCatching { Http.gson.fromJson(it, AuthSession::class.java) }.getOrNull()
    }?.also { _currentUser.value = it.user }

    private fun saveSession(s: AuthSession?) {
        session = s
        store.set(s?.let { Http.gson.toJson(it) })
        _currentUser.value = s?.user
    }

    private fun jwtExpiryMs(jwt: String): Long {
        val payload = jwt.split(".")[1]
        val json = String(Base64.getUrlDecoder().decode(payload))
        return JsonParser.parseString(json).asJsonObject.get("exp").asLong * 1000L
    }

    private suspend fun postSession(path: String, body: Any): NikolinusUser {
        val text = Http.request("${baseUrl.trimEnd('/')}$path", "POST", body)
        val s = Http.gson.fromJson(text, AuthSession::class.java)
        saveSession(s)
        return s.user
    }

    suspend fun signUp(email: String, password: String, displayName: String? = null): NikolinusUser =
        postSession("/signup", mapOf("email" to email, "password" to password, "displayName" to displayName))

    suspend fun signIn(email: String, password: String): NikolinusUser =
        postSession("/signin", mapOf("email" to email, "password" to password))

    suspend fun signInWithGoogle(idToken: String): NikolinusUser =
        postSession("/google", mapOf("idToken" to idToken))

    suspend fun sendPhoneOtp(phoneNumber: String): String {
        val text = Http.request("${baseUrl.trimEnd('/')}/phone/send", "POST", mapOf("phoneNumber" to phoneNumber))
        return JsonParser.parseString(text).asJsonObject.get("verificationId").asString
    }

    suspend fun verifyPhoneOtp(verificationId: String, code: String): NikolinusUser =
        postSession("/phone/verify", mapOf("verificationId" to verificationId, "code" to code))

    suspend fun signInAnonymously(): NikolinusUser =
        postSession("/anonymous", emptyMap<String, Any>())

    suspend fun sendEmailVerification() {
        val t = token() ?: throw NikolinusException(401, "denied")
        Http.request("${baseUrl.trimEnd('/')}/verify-email/send", "POST", emptyMap<String, Any>(), mapOf("authorization" to "Bearer $t"))
    }

    suspend fun confirmEmailVerification(token: String) {
        Http.request("${baseUrl.trimEnd('/')}/verify-email/confirm", "POST", mapOf("token" to token))
    }

    suspend fun requestPasswordReset(email: String) {
        Http.request("${baseUrl.trimEnd('/')}/password-reset/request", "POST", mapOf("email" to email))
    }

    suspend fun confirmPasswordReset(token: String, newPassword: String) {
        Http.request("${baseUrl.trimEnd('/')}/password-reset/confirm", "POST", mapOf("token" to token, "newPassword" to newPassword))
    }

    suspend fun changePassword(currentPassword: String, newPassword: String) {
        val t = token() ?: throw NikolinusException(401, "denied")
        Http.request(
            "${baseUrl.trimEnd('/')}/password/change",
            "POST",
            mapOf("currentPassword" to currentPassword, "newPassword" to newPassword),
            mapOf("authorization" to "Bearer $t")
        )
    }

    suspend fun updateProfile(displayName: String? = null, photoUrl: String? = null): NikolinusUser {
        val t = token() ?: throw NikolinusException(401, "denied")
        val body = buildMap<String, Any> {
            if (displayName != null) put("displayName", displayName)
            if (photoUrl != null) put("photoUrl", photoUrl)
        }
        val text = Http.request("${baseUrl.trimEnd('/')}/me", "PATCH", body, mapOf("authorization" to "Bearer $t"))
        val u = Http.gson.fromJson(text, NikolinusUser::class.java)
        session?.let { saveSession(it.copy(user = u)) }
        return u
    }

    suspend fun reload(): NikolinusUser? {
        val t = token() ?: return null
        val text = Http.request("${baseUrl.trimEnd('/')}/me", "GET", headers = mapOf("authorization" to "Bearer $t"))
        val u = Http.gson.fromJson(text, NikolinusUser::class.java)
        session?.let { saveSession(it.copy(user = u)) }
        return u
    }

    suspend fun deleteAccount(password: String? = null) {
        val t = token() ?: throw NikolinusException(401, "denied")
        val body = if (password != null) mapOf("password" to password) else emptyMap()
        Http.request("${baseUrl.trimEnd('/')}/me", "DELETE", body, mapOf("authorization" to "Bearer $t"))
        saveSession(null)
    }

    suspend fun signOut() {
        val s = session
        saveSession(null)
        if (s != null) {
            runCatching { Http.request("${baseUrl.trimEnd('/')}/signout", "POST", mapOf("refresh" to s.refresh)) }
        }
    }

    suspend fun token(): String? = mutex.withLock {
        val s = session ?: return null
        if (jwtExpiryMs(s.access) - System.currentTimeMillis() > 30_000L) return s.access
        return try {
            val text = Http.request("${baseUrl.trimEnd('/')}/refresh", "POST", mapOf("refresh" to s.refresh))
            val next = Http.gson.fromJson(text, AuthSession::class.java)
            saveSession(next)
            next.access
        } catch (e: NikolinusException) {
            if (e.status == 401) saveSession(null)
            null
        } catch (_: Throwable) {
            null
        }
    }
}
