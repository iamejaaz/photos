package io.frappe.photos;

import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import org.json.JSONObject;

final class SecureTransport {
    static boolean isOrigin(String value) {
        try {
            URI uri = URI.create(value);
            return value.startsWith("https://") && uri.getHost() != null && uri.getUserInfo() == null
                && uri.getRawPath().isEmpty() && uri.getRawQuery() == null && uri.getRawFragment() == null;
        } catch (RuntimeException invalid) {
            return false;
        }
    }

    static HttpURLConnection open(String url) throws IOException {
        URI uri;
        try { uri = URI.create(url); }
        catch (IllegalArgumentException invalid) { throw new IOException("Invalid media URL"); }
        if (!"https".equals(uri.getScheme()) || uri.getHost() == null || uri.getUserInfo() != null || uri.getRawFragment() != null)
            throw new IOException("Secure HTTPS connection required");
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setUseCaches(false);
        return connection;
    }

    static HttpURLConnection download(String url, JSONObject headers, String range) throws IOException {
        String site;
        String token;
        synchronized (PhotosMediaHandler.class) {
            site = PhotosMediaHandler.origin;
            token = PhotosMediaHandler.token;
        }
        if (!isOrigin(site) || !url.startsWith(site + "/") || token.isEmpty()) throw new IOException("Invalid media site");
        String auth = "Bearer " + token;
        if (headers != null && !auth.equals(headers.optString("Authorization"))) throw new IOException("Media session changed");
        HttpURLConnection connection = open(url);
        connection.setRequestProperty("Authorization", auth);
        connection.setRequestProperty("X-Photos-App", "1");
        for (int i = 0; i < 2; i++) {
            connection.setConnectTimeout(20_000);
            connection.setReadTimeout(120_000);
            if (range != null) connection.setRequestProperty("Range", range);
            int status = connection.getResponseCode();
            if (!site.equals(PhotosMediaHandler.origin) || !token.equals(PhotosMediaHandler.token)) {
                connection.disconnect();
                throw new IOException("Media session changed");
            }
            if (status < 300 || status >= 400) return connection;
            String next = connection.getHeaderField("Location");
            connection.disconnect();
            if (i != 0 || next == null || status != 302) break;
            if (next.startsWith("/") && !next.startsWith("//")) next = site + next;
            if (!next.startsWith(site + "/private/files/")) throw new IOException("Untrusted media redirect");
            connection = open(next);
        }
        throw new IOException("Unexpected media redirect");
    }

    private SecureTransport() {}
}
