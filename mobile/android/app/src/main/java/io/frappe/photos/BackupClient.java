package io.frappe.photos;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.ConnectException;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.net.UnknownHostException;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

final class BackupClient {
    static final class SignedOut extends IOException {
        SignedOut() { super("Sign in to Frappe Photos again to keep backing up"); }
    }

    static final class Rejected extends IOException {
        Rejected(String message) { super(message); }
    }

    static class Refused extends IOException {
        Refused(String message) { super(message); }
    }

    static final class Conflict extends Refused {
        final String freeTitle;
        Conflict(String message, String freeTitle) { super(message); this.freeTitle = freeTitle; }
    }

    static final class Dropped extends IOException {
        Dropped(IOException cause, String host) { super(reason(cause, host), cause); }
    }

    static final class ServerError extends IOException {
        final int status;
        ServerError(int status) { super("The site answered " + status); this.status = status; }
    }

    static String reason(IOException cause, String host) {
        if (cause instanceof ServerError) {
            int status = ((ServerError) cause).status;
            if (status == 503) return host + " is being updated. Backup continues when it is back.";
            if (status == 502 || status == 504) return host + " is not responding. Backup tries again in a minute.";
            return host + " ran into an error (" + status + "). Backup tries again in a minute.";
        }
        if (cause instanceof UnknownHostException) return "Can't find " + host + ". Check your internet connection.";
        if (cause instanceof SocketTimeoutException) return host + " took too long to answer. Backup tries again in a minute.";
        if (cause instanceof ConnectException) return "Can't connect to " + host + ". Backup tries again in a minute.";
        return "The connection to " + host + " dropped. Backup tries again in a minute.";
    }

    private static final int ATTEMPTS = 3;
    private static final long FIRST_PAUSE_MS = 2_000;

    interface Attempt<T> { T run(int tried) throws IOException; }

    <T> T retrying(Attempt<T> attempt) throws IOException {
        IOException last = null;
        for (int tried = 0; tried < ATTEMPTS; tried++) {
            try {
                return attempt.run(tried);
            } catch (SignedOut | Rejected | Refused e) {
                throw e;
            } catch (ServerError e) {
                if (e.status == 503) throw new Dropped(e, host());
                last = e;
                pause(tried);
            } catch (IOException e) {
                if (siteDown(e)) throw e;
                last = e;
                pause(tried);
            }
            if (Thread.currentThread().isInterrupted()) break;
        }
        throw new Dropped(last, host());
    }

    private static void pause(int tried) {
        try {
            Thread.sleep(FIRST_PAUSE_MS << tried);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
    }

    static boolean siteDown(IOException e) {
        return e.getCause() instanceof ServerError && ((ServerError) e.getCause()).status == 503;
    }

    private static final String TOKEN = "/api/method/frappe.integrations.oauth2.get_token";
    private final BackupStore store;

    BackupClient(BackupStore store) { this.store = store; }

    private String host() {
        try { return new URL(store.site()).getHost(); } catch (IOException e) { return "The site"; }
    }

    String uploadFolder() throws IOException {
        String folder = retrying(tried -> call("POST", "/api/method/photos.api.backup.upload_folder", "{}", "application/json")).optString("message", "");
        if (folder.isEmpty()) throw new IOException("The site has no Photos folder for this account");
        return folder;
    }

    JSONArray missing(JSONArray hashes) throws IOException {
        JSONObject body = new JSONObject();
        try { body.put("hashes", hashes); } catch (JSONException e) { throw new IOException(e); }
        return retrying(tried -> call("POST", "/api/method/photos.api.backup.missing", body.toString(), "application/json")).optJSONArray("message");
    }

    JSONArray backedUp(JSONArray files) throws IOException {
        JSONObject body = new JSONObject();
        try { body.put("files", files); } catch (JSONException e) { throw new IOException(e); }
        return retrying(tried -> call("POST", "/api/method/photos.api.backup.backed_up", body.toString(), "application/json")).optJSONArray("message");
    }

    void mark(String file, String sha1) throws IOException {
        JSONObject body = new JSONObject();
        try { body.put("file", file); body.put("sha1", sha1); } catch (JSONException e) { throw new IOException(e); }
        retrying(tried -> call("POST", "/api/method/photos.api.backup.mark", body.toString(), "application/json"));
    }

    String upload(String parent, String name, String mime, long size, long modified, String sha1, ChunkSource source) throws IOException {
        return retrying(tried -> {
            if (tried > 0 && !isMissing(sha1)) return null;
            return uploadOnce(parent, name, mime, size, modified, sha1, source);
        });
    }

    private boolean isMissing(String sha1) throws IOException {
        JSONArray missing = missing(new JSONArray().put(sha1));
        return missing == null || missing.length() > 0;
    }

    private static final String DRIVE = "/api/suite/drive/";
    private static final String JSON = "application/json";
    private static final long CHUNK_BYTES = 16L * 1024 * 1024;

    private String uploadOnce(String parent, String name, String mime, long size, long modified, String sha1, ChunkSource source) throws IOException {
        JSONObject open = new JSONObject();
        put(open, "parent_node", parent);
        put(open, "size", size);
        if (mime != null && !mime.isEmpty()) put(open, "mime", mime);
        String title = name;
        JSONObject session;
        try {
            session = openUpload(open, title);
        } catch (Conflict e) {
            if (e.freeTitle == null) throw e;
            title = e.freeTitle;
            session = openUpload(open, title);
        }
        String id = session.optString("upload_id", "");
        if (id.isEmpty()) throw new IOException("The site did not start the upload");
        String path = DRIVE + "uploads/" + encode(id);
        if ("direct".equals(session.optString("mode"))) sendDirect(session, title, mime, size, source);
        else {
            long offset = 0;
            while (offset < size) {
                byte[] chunk = source.read(offset, (int) Math.min(CHUNK_BYTES, size - offset));
                long received = data(call("PUT", path + "/chunk?offset=" + offset, chunk, "application/octet-stream")).optLong("received", -1);
                if (received <= offset || received > size) throw new IOException("The site lost part of the upload");
                offset = received;
            }
        }
        JSONObject finish = new JSONObject();
        put(finish, "parent_node", parent);
        if (modified > 0) put(finish, "content_modified", isoTime(modified));
        JSONObject node;
        try {
            node = finishUpload(path, finish, title);
        } catch (Conflict e) {
            if (e.freeTitle == null) throw e;
            node = finishUpload(path, finish, e.freeTitle);
        }
        String result = node.optString("name", "");
        if (result.isEmpty()) throw new IOException("Upload did not return a file");
        return result;
    }

    private JSONObject openUpload(JSONObject open, String filename) throws IOException {
        put(open, "filename", filename);
        return data(call("POST", DRIVE + "uploads", open.toString(), JSON));
    }

    private JSONObject finishUpload(String path, JSONObject finish, String title) throws IOException {
        put(finish, "title", title);
        return data(call("POST", path + "/finish", finish.toString(), JSON));
    }

    private void sendDirect(JSONObject session, String name, String mime, long size, ChunkSource source) throws IOException {
        JSONObject fields = session.optJSONObject("fields");
        String boundary = "photos" + UUID.randomUUID().toString().replace("-", "");
        ByteArrayOutputStream head = new ByteArrayOutputStream();
        if (fields != null) {
            java.util.Iterator<String> keys = fields.keys();
            while (keys.hasNext()) {
                String key = keys.next();
                writeText(head, "--" + boundary + "\r\nContent-Disposition: form-data; name=\"" + key + "\"\r\n\r\n" + fields.optString(key) + "\r\n");
            }
        }
        String type = mime == null || mime.isEmpty() ? "application/octet-stream" : mime;
        writeText(head, "--" + boundary + "\r\nContent-Disposition: form-data; name=\"file\"; filename=\"" + name.replace("\"", "") + "\"\r\nContent-Type: " + type + "\r\n\r\n");
        byte[] tail = ("\r\n--" + boundary + "--\r\n").getBytes(StandardCharsets.UTF_8);
        HttpURLConnection connection = (HttpURLConnection) new URL(session.optString("url")).openConnection();
        connection.setRequestMethod("POST");
        connection.setConnectTimeout(20_000);
        connection.setReadTimeout(120_000);
        connection.setDoOutput(true);
        connection.setRequestProperty("Content-Type", "multipart/form-data; boundary=" + boundary);
        connection.setFixedLengthStreamingMode(head.size() + size + tail.length);
        try (OutputStream out = connection.getOutputStream()) {
            head.writeTo(out);
            for (long offset = 0; offset < size; offset += CHUNK_BYTES) out.write(source.read(offset, (int) Math.min(CHUNK_BYTES, size - offset)));
            out.write(tail);
        }
        Response response = Response.read(connection);
        if (response.status >= 500) throw new ServerError(response.status);
        if (response.status >= 300) throw new Refused("Storage refused the file");
    }

    private static void writeText(ByteArrayOutputStream out, String text) {
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        out.write(bytes, 0, bytes.length);
    }

    private static void put(JSONObject object, String key, Object value) throws IOException {
        try { object.put(key, value); } catch (JSONException e) { throw new IOException(e); }
    }

    private static JSONObject data(JSONObject response) throws IOException {
        JSONObject data = response.optJSONObject("data");
        if (data == null) throw new IOException("The site sent an unexpected answer");
        return data;
    }

    private static String isoTime(long millis) {
        java.text.SimpleDateFormat format = new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", java.util.Locale.US);
        format.setTimeZone(java.util.TimeZone.getTimeZone("UTC"));
        return format.format(new java.util.Date(millis));
    }

    interface ChunkSource { byte[] read(long offset, int length) throws IOException; }

    private JSONObject call(String method, String path, Object body, String contentType) throws IOException {
        ensureFresh();
        Response response = send(method, path, body, contentType);
        if (response.status == 401) {
            refresh();
            response = send(method, path, body, contentType);
        }
        if (response.status == 400 || response.status == 413 || response.status == 415 || response.status == 417) throw new Rejected(serverMessage(response));
        if (response.status >= 500) throw new ServerError(response.status);
        if (response.status == 409) throw new Conflict(serverMessage(response), freeTitle(response));
        if (response.status >= 400) throw new Refused(serverMessage(response));
        try { return new JSONObject(response.body.isEmpty() ? "{}" : response.body); } catch (JSONException e) { throw new IOException(e); }
    }

    private Response send(String method, String path, Object body, String contentType) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) new URL(store.site() + path).openConnection();
        connection.setRequestMethod(method);
        connection.setConnectTimeout(20_000);
        connection.setReadTimeout(120_000);
        connection.setRequestProperty("Authorization", "Bearer " + store.accessToken());
        connection.setRequestProperty("Accept", "application/json");
        connection.setRequestProperty("Connection", "close");
        if (body != null) {
            byte[] bytes = body instanceof byte[] ? (byte[]) body : ((String) body).getBytes(StandardCharsets.UTF_8);
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", contentType);
            connection.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream out = connection.getOutputStream()) { out.write(bytes); }
        }
        return Response.read(connection);
    }

    private void ensureFresh() throws IOException {
        if (!store.signedIn()) throw new SignedOut();
        if (store.expiresAt() - System.currentTimeMillis() < 60_000) refreshIfExpiring();
    }

    private synchronized void refreshIfExpiring() throws IOException {
        if (store.expiresAt() - System.currentTimeMillis() < 60_000) refresh();
    }

    private synchronized void refresh() throws IOException {
        String form = "grant_type=refresh_token&refresh_token=" + encode(store.refreshToken()) + "&client_id=" + encode(store.clientId());
        HttpURLConnection connection = (HttpURLConnection) new URL(store.site() + TOKEN).openConnection();
        connection.setRequestMethod("POST");
        connection.setConnectTimeout(20_000);
        connection.setReadTimeout(30_000);
        connection.setDoOutput(true);
        connection.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
        try (OutputStream out = connection.getOutputStream()) { out.write(form.getBytes(StandardCharsets.UTF_8)); }
        Response response = Response.read(connection);
        if (response.status >= 500) throw new ServerError(response.status);
        try {
            JSONObject data = new JSONObject(response.body);
            if (response.status == 429) throw new IOException("The site is busy");
            if (response.status >= 400 || !data.has("access_token")) {
                store.signOut();
                throw new SignedOut();
            }
            store.saveTokens(data.getString("access_token"), data.optString("refresh_token", store.refreshToken()), data.optLong("expires_in", 3600));
        } catch (JSONException e) {
            throw new IOException("The site sent an unexpected answer");
        }
    }

    static void revoke(String site, String clientId, String refreshToken) {
        try {
            HttpURLConnection connection = (HttpURLConnection) new URL(site + "/api/method/frappe.integrations.oauth2.revoke_token").openConnection();
            connection.setRequestMethod("POST");
            connection.setConnectTimeout(20_000);
            connection.setReadTimeout(30_000);
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
            try (OutputStream out = connection.getOutputStream()) { out.write(("token=" + encode(refreshToken) + "&token_type_hint=refresh_token&client_id=" + encode(clientId)).getBytes(StandardCharsets.UTF_8)); }
            Response.read(connection);
        } catch (IOException ignored) {
        }
    }

    private static String encode(String value) {
        try {
            return URLEncoder.encode(value, "UTF-8");
        } catch (java.io.UnsupportedEncodingException e) {
            throw new IllegalStateException(e);
        }
    }

    private static JSONObject firstError(Response response) {
        try {
            JSONArray errors = new JSONObject(response.body).optJSONArray("errors");
            return errors == null ? null : errors.optJSONObject(0);
        } catch (JSONException e) {
            return null;
        }
    }

    private static String freeTitle(Response response) {
        JSONObject error = firstError(response);
        String title = error == null ? "" : error.optString("free_title", "");
        return title.isEmpty() ? null : title;
    }

    private static String serverMessage(Response response) {
        JSONObject error = firstError(response);
        if (error != null && !error.optString("message", "").isEmpty()) return error.optString("message");
        try {
            JSONObject data = new JSONObject(response.body);
            String messages = data.optString("_server_messages", "");
            if (!messages.isEmpty()) return new JSONObject(new JSONArray(messages).getString(0)).optString("message", "Upload failed");
            return data.optString("exception", "The site answered " + response.status);
        } catch (JSONException e) {
            return "The site answered " + response.status;
        }
    }

    private static final class Response {
        final int status;
        final String body;
        Response(int status, String body) { this.status = status; this.body = body; }
        static Response read(HttpURLConnection connection) throws IOException {
            int status = connection.getResponseCode();
            InputStream stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            if (stream != null) {
                byte[] buffer = new byte[8192];
                int read;
                while ((read = stream.read(buffer)) > 0) out.write(buffer, 0, read);
                stream.close();
            }
            connection.disconnect();
            return new Response(status, out.toString(StandardCharsets.UTF_8.name()));
        }
    }
}
