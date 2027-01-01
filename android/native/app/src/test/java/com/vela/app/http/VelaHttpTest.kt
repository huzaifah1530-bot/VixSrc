package com.vela.app.http

import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.io.InterruptedIOException
import java.net.ConnectException
import java.net.ServerSocket
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import javax.net.ssl.SSLHandshakeException
import kotlin.concurrent.thread

class VelaHttpTest {
    @Test fun desktopUserAgentUnlessTheCallerSetsOne() {
        val plain = VelaHttpPlugin.buildRequest("https://example.com/", "GET", emptyList(), null)
        assertEquals(VelaHttpPlugin.DESKTOP_UA, plain.header("User-Agent"))
        val own = VelaHttpPlugin.buildRequest("https://example.com/", "GET", listOf("user-agent" to "Vela (+x)"), null)
        assertEquals(listOf("Vela (+x)"), own.headers("User-Agent"))
    }

    @Test fun headersPassAsGiven() {
        val r = VelaHttpPlugin.buildRequest(
            "https://example.com/", "GET",
            listOf("Referer" to "https://a.example/", "Origin" to "https://a.example", "Cookie" to "a=1", "X-Two" to "1", "X-Two" to "2"),
            null,
        )
        assertEquals("https://a.example/", r.header("Referer"))
        assertEquals("https://a.example", r.header("Origin"))
        assertEquals("a=1", r.header("Cookie"))
        assertEquals(listOf("1", "2"), r.headers("X-Two"))
    }

    @Test fun bodiesWithoutAddedContentType() {
        val r = VelaHttpPlugin.buildRequest("https://example.com/", "POST", listOf("Content-Type" to "application/json"), "{\"a\":1}".toByteArray())
        assertNull(r.body!!.contentType())
        assertEquals("application/json", r.header("Content-Type"))
        val sent = Buffer().also { r.body!!.writeTo(it) }.readUtf8()
        assertEquals("{\"a\":1}", sent)
        // Node's fetch sends an empty body for a POST without one; OkHttp needs it spelled out.
        assertEquals(0L, VelaHttpPlugin.buildRequest("https://example.com/", "POST", emptyList(), null).body!!.contentLength())
        assertNull(VelaHttpPlugin.buildRequest("https://example.com/", "DELETE", emptyList(), null).body)
    }

    @Test(expected = IllegalArgumentException::class) fun badUrlRefusedBeforeSending() {
        VelaHttpPlugin.buildRequest("not a url", "GET", emptyList(), null)
    }

    @Test fun errorCodesLikeNode() {
        assertEquals("ENOTFOUND", VelaHttpPlugin.errorCode(UnknownHostException("x")))
        assertEquals("ECONNREFUSED", VelaHttpPlugin.errorCode(ConnectException("x")))
        assertEquals("ETIMEDOUT", VelaHttpPlugin.errorCode(SocketTimeoutException("x")))
        assertEquals("ETIMEDOUT", VelaHttpPlugin.errorCode(InterruptedIOException("timeout")))
        assertEquals("CERT", VelaHttpPlugin.errorCode(SSLHandshakeException("x")))
        assertEquals("ECONNRESET", VelaHttpPlugin.errorCode(java.io.IOException("unexpected end of stream")))
    }

    /** `redirect: 'manual'` hands back the 3xx with its Location; `'follow'` goes on to the next address. */
    @Test fun manualRedirectReturnsTheRedirect() {
        ServerSocket(0).use { server ->
            val port = server.localPort
            thread(isDaemon = true) {
                repeat(3) {
                    server.accept().use { s ->
                        val line = s.getInputStream().bufferedReader().readLine() ?: ""
                        val reply = if (line.startsWith("GET /from ")) {
                            "HTTP/1.1 302 Found\r\nLocation: /to\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        } else {
                            "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
                        }
                        s.getOutputStream().apply { write(reply.toByteArray()); flush() }
                    }
                }
            }
            val req = VelaHttpPlugin.buildRequest("http://127.0.0.1:$port/from", "GET", emptyList(), null)
            VelaHttpPlugin.manualClient.newCall(req).execute().use {
                assertEquals(302, it.code)
                assertEquals("/to", it.header("Location"))
                assertNull(it.priorResponse)
            }
            VelaHttpPlugin.followClient.newCall(req).execute().use {
                assertEquals(200, it.code)
                assertEquals("http://127.0.0.1:$port/to", it.request.url.toString())
                assertEquals("ok", it.body.string())
            }
        }
    }
}
