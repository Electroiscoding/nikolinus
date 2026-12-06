package com.nikolinus.sdk

import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NikolinusSdkTest {
    private val authUrl = System.getenv("NK_AUTH_URL") ?: "http://127.0.0.1:4101"
    private val dbUrl = System.getenv("NK_DB_URL") ?: "http://127.0.0.1:4102"
    private val fnUrl = System.getenv("NK_FN_URL") ?: "http://127.0.0.1:4103"
    private val stUrl = System.getenv("NK_ST_URL") ?: "http://127.0.0.1:4104"
    private val svcKey = System.getenv("NK_SVC_KEY") ?: "45321f59d002bdcaeed7fc325e608d9d40e3e0fd89eaeba23ec159e1b1235a9d"

    private fun client(extra: Map<String, String> = emptyMap()) = Nikolinus(
        NikolinusConfig(
            authUrl = authUrl,
            databaseUrl = dbUrl,
            functionsUrl = fnUrl,
            storageUrl = stUrl,
            extraHeaders = extra
        )
    )

    @Test
    fun fullEndToEndSdkFlow() = runBlocking {
        val adminDb = DatabaseClient(dbUrl, extraHeaders = mapOf("x-service-key" to svcKey))
        val adminSt = StorageClient(stUrl, extraHeaders = mapOf("x-service-key" to svcKey))
        // Ensure rules allow auth posts and owner storage
        Http.request("$dbUrl/rules", "PUT", mapOf("pattern" to "posts", "read" to "auth", "write" to "auth"), mapOf("x-service-key" to svcKey))
        Http.request("$dbUrl/rules", "PUT", mapOf("pattern" to "chats", "read" to "member", "write" to "member"), mapOf("x-service-key" to svcKey))
        Http.request("$dbUrl/rules", "PUT", mapOf("pattern" to "chats/*/messages", "read" to "member", "write" to "member"), mapOf("x-service-key" to svcKey))
        Http.request("$stUrl/rules", "PUT", mapOf("prefix" to "avatars", "read" to "public", "write" to "owner"), mapOf("x-service-key" to svcKey))

        val nk = client()
        val email = "kt_${System.currentTimeMillis()}@test.co"
        val user = nk.auth.signUp(email, "password123", "Kotlin User")
        assertEquals(email, user.email)
        assertEquals("Kotlin User", user.displayName)
        assertNotNull(nk.auth.currentUser.value)

        val updated = nk.auth.updateProfile(displayName = "Kotlin Pro")
        assertEquals("Kotlin Pro", updated.displayName)
        assertEquals("Kotlin Pro", nk.auth.reload()?.displayName)

        // Subcollections & member rules
        val chatId = "kt_chat_${System.currentTimeMillis()}"
        nk.database.collection("chats").doc(chatId).set(mapOf("members" to listOf(email), "name" to "KT Room"))
        val msg = nk.database.collection("chats").doc(chatId).collection("messages").add(mapOf("text" to "hi from kotlin"))
        assertEquals("hi from kotlin", msg.getString("text"))

        // FieldValue & query
        val post = nk.database.collection("posts").add(
            mapOf(
                "text" to "kotlin post",
                "commentCount" to FieldValue.increment(1),
                "likes" to FieldValue.arrayUnion(user.id),
                "ts" to FieldValue.serverTimestamp()
            )
        )
        assertEquals(1L, post.getLong("commentCount"))

        nk.database.runTransaction { tx ->
            val snap = tx.get(nk.database.collection("posts").doc(post.id))!!
            assertEquals(1L, snap.getLong("commentCount"))
            tx.update(nk.database.collection("posts").doc(post.id), mapOf("commentCount" to FieldValue.increment(2)))
        }

        val queried = nk.database.collection("posts")
            .whereArrayContains("likes", user.id)
            .whereEqualTo("__name__", post.id)
            .orderBy("commentCount", descending = true)
            .limit(5)
            .get()
        assertEquals(1, queried.size)
        assertEquals(3L, queried[0].getLong("commentCount"))
        assertEquals(1, nk.database.collection("posts").whereEqualTo("__name__", post.id).count())

        // Realtime SSE Flow
        val live = withTimeout(5000) {
            nk.database.collection("posts").doc(post.id).onSnapshot { it.printStackTrace() }.first { it != null }
        }
        assertEquals(3L, live?.getLong("commentCount"))

        // Ephemeral Typing Indicator / Presence
        val typing = nk.database.presence(chatId)
        typing.set(mapOf("typing" to true, "name" to "Kotlin Pro"), ttlMs = 5000L)
        val livePresence = withTimeout(5000) {
            typing.watch { it.printStackTrace() }.first { it.containsKey(user.id) }
        }
        assertEquals(true, livePresence[user.id]?.get("typing"))
        typing.clear()
        assertTrue(typing.get().isEmpty())

        // Storage
        val ref = nk.storage.ref("avatars/${user.id}/hello.txt")
        val meta = ref.putBytes("kotlin storage".toByteArray(), "text/plain")
        assertEquals(14L, meta.size)
        assertEquals("kotlin storage", String(ref.getBytes()))
        assertTrue(nk.storage.ref("avatars/${user.id}").list().isNotEmpty())
        ref.delete()

        // Functions
        val fnOut = nk.functions.call("hello", mapOf("name" to "kotlin"))?.asJsonObject
        assertEquals("hello kotlin", fnOut?.get("message")?.asString)

        // Cleanup
        nk.auth.deleteAccount("password123")
        assertNull(nk.auth.currentUser.value)
        assertNotNull(adminDb)
        assertNotNull(adminSt)
    }
}
