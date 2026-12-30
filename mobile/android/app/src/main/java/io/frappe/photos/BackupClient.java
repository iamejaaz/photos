package io.frappe.photos;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.EOFException;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.ConnectException;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.util.Date;
import java.util.HashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TimeZone;
import java.net.UnknownHostException;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

final class BackupClient {
    static final class SignedOut extends IOException {
        SignedOut() { super("Sign in to Frappe Photos again to keep backing up"); }
    }

    static final class StorageFull extends IOException {
        StorageFull(String message) { super(message); }
    }

    static final class Rejected extends IOException {
        Rejected(String message) { super(message); }
    }

    static class Refused extends IOException {
        Refused(String message) { super(message); }
    }

    static final class Conflict extends Refused {
        Conflict(String message) { super(message); }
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
                if (tried + 1 < ATTEMPTS) pause(tried);
            } catch (IOException e) {
                if (siteDown(e)) throw e;
                last = e;
                if (tried + 1 < ATTEMPTS) pause(tried);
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

    final String account;
    final String site;
    final String vaultKey;
    private boolean proofsMissing;

    BackupClient(BackupStore store) {
        this.store = store;
        synchronized (BackupStore.class) {
            account = store.account();
            site = store.site();
            vaultKey = store.vaultKey();
        }
    }

    void checkAccount() throws SignedOut {
        synchronized (BackupStore.class) {
            if (vaultKey.isEmpty() || !store.signedIn() || !SecureTransport.isOrigin(site) || !account.equals(store.account())
                    || !vaultKey.equals(store.vaultKey()) || Thread.currentThread().isInterrupted()) throw new SignedOut();
        }
    }

    private String host() {
        try { return new URL(store.site()).getHost(); } catch (IOException e) { return "The site"; }
    }

    String uploadFolder() throws IOException {
        JSONObject status = retrying(tried -> call("POST", "/api/method/photos.api.vault.status", "{}", JSON)).optJSONObject("message");
        checkAccount();
        if (status == null || !store.user().equals(status.optString("user")) || status.isNull("envelope"))
            throw new Refused("Unlock encrypted backup for this account");
        String folder = retrying(tried -> call("POST", "/api/method/photos.api.backup.upload_folder", "{}", "application/json")).optString("message", "");
        if (folder.isEmpty()) throw new IOException("The site has no Photos folder for this account");
        return folder;
    }

    JSONArray missing(JSONArray names) throws IOException {
        JSONObject body = new JSONObject();
        put(body, "names", names);
        JSONArray answer = retrying(tried -> call("POST", "/api/method/photos.api.vault.missing", body.toString(), JSON)).optJSONArray("message");
        if (answer == null) throw new IOException("Invalid encrypted backup response");
        HashSet<String> requested = new HashSet<>();
        for (int i = 0; i < names.length(); i++) requested.add(names.optString(i));
        for (int i = 0; i < answer.length(); i++) {
            if (!requested.remove(answer.optString(i))) throw new IOException("Invalid encrypted backup response");
        }
        return answer;
    }

    Set<String> proven(Map<String, Long> sizes) throws IOException {
        if (sizes.isEmpty() || proofsMissing) return new HashSet<>();
        try {
            return retrying(tried -> readProofs(sizes));
        } catch (Dropped e) {
            return new HashSet<>();
        }
    }

    private Set<String> readProofs(Map<String, Long> sizes) throws IOException {
        Set<String> found = new HashSet<>();
        JSONObject query = new JSONObject();
        put(query, "names", new JSONArray(sizes.keySet()));
        byte[] key = android.util.Base64.decode(vaultKey, android.util.Base64.NO_WRAP);
        ensureFresh();
        HttpURLConnection connection = authenticated("POST", "/api/method/photos.api.vault.proofs");
        try {
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", JSON);
            try (OutputStream out = connection.getOutputStream()) { out.write(query.toString().getBytes(StandardCharsets.UTF_8)); }
            int status = connection.getResponseCode();
            if (status >= 500) throw new ServerError(status);
            proofsMissing = status == 404 || status == 417;
            if (status != 200) return found;
            try (DataInputStream in = new DataInputStream(new BufferedInputStream(connection.getInputStream()))) {
                for (int i = 0; i < sizes.size(); i++) {
                    JSONObject head = new JSONObject(new String(read(in, in.readInt()), StandardCharsets.UTF_8));
                    byte[] packet = read(in, head.optInt("size", -1));
                    String title = head.optString("title");
                    Long size = sizes.get(title);
                    if (size != null && VaultPhoto.proves(packet, head.optLong("stored"), key, title, size)) found.add(title);
                }
            } catch (EOFException | JSONException e) {
                return found;
            }
        } finally {
            connection.disconnect();
        }
        checkAccount();
        return found;
    }

    private static byte[] read(DataInputStream in, int length) throws IOException {
        if (length < 0 || length > 524288) throw new IOException("Invalid backup proof");
        byte[] bytes = new byte[length];
        in.readFully(bytes);
        return bytes;
    }

    String verified(String title, long originalSize) throws IOException {
        JSONObject query = new JSONObject();
        put(query, "title", title);
        JSONArray files = call("POST", "/api/method/photos.api.vault.library", query.toString(), JSON).optJSONArray("message");
        if (files == null) throw new IOException("Invalid backup lookup");
        if (files.length() == 0) return null;
        JSONObject file = files.optJSONObject(0);
        if (files.length() != 1 || file == null || !title.equals(file.optString("title")) || file.optString("name").isEmpty())
            throw new Rejected("Ambiguous encrypted backup");
        ensureFresh();
        String path = "/api/method/photos.api.vault.original?node=" + encode(file.optString("name"));
        HttpURLConnection connection = authenticated("GET", path);
        try {
            if (connection.getResponseCode() == 403) throw new Rejected("Unlock hidden photos to verify this backup");
            if (connection.getResponseCode() != 200) throw new IOException("Cannot read existing backup");
            try (InputStream stream = connection.getInputStream()) {
                VaultPhoto.verify(stream, android.util.Base64.decode(vaultKey, android.util.Base64.NO_WRAP), title, originalSize);
            } catch (VaultPhoto.InvalidBackup | java.io.EOFException e) {
                throw new Rejected("Cannot verify existing backup. Local file retained.");
            }
            checkAccount();
            return file.optString("name");
        } finally {
            connection.disconnect();
        }
    }

    void index(String node, String details) throws IOException {
        JSONObject body = new JSONObject();
        put(body, "node", node);
        put(body, "packet", VaultPhoto.index(android.util.Base64.decode(vaultKey, android.util.Base64.NO_WRAP), node, details));
        call("POST", "/api/method/photos.api.vault.set_index", body.toString(), JSON);
    }

    void screen(String node, String packet) throws IOException {
        JSONObject body = new JSONObject();
        put(body, "node", node);
        put(body, "packet", packet);
        call("POST", "/api/method/photos.api.vault.set_screen", body.toString(), JSON);
    }

    String upload(String parent, String name, long size, long originalSize, long taken, File ticket, ChunkSource source) throws IOException {
        if (!name.matches("[a-f0-9]{64}\\.penc") || size <= 0) throw new Rejected("Invalid encrypted file");
        return retrying(tried -> {
            String stored = tried > 0 ? verified(name, originalSize) : null;
            if (stored != null) return stored;
            try {
                return uploadOnce(parent, name, size, taken, ticket, source);
            } catch (Conflict e) {
                stored = verified(name, originalSize);
                if (stored != null) return stored;
                throw e;
            }
        });
    }

    private static final String DRIVE = "/api/suite/drive/";
    private static final String JSON = "application/json";
    private static final long CHUNK_BYTES = 4L * 1024 * 1024;

    private long received(String id, long size) throws IOException {
        try {
            long received = data(call("PUT", DRIVE + "uploads/" + encode(id) + "/chunk?offset=0", new byte[0], "application/octet-stream")).optLong("received", -1);
            return received > size ? -1 : received;
        } catch (Rejected | Refused e) {
            return -1;
        }
    }

    private static String readTicket(File ticket, String parent) throws IOException {
        if (!ticket.exists()) return "";
        try (DataInputStream in = new DataInputStream(new FileInputStream(ticket))) {
            String id = in.readUTF();
            return in.readUTF().equals(parent) ? id : "";
        } catch (EOFException e) {
            return "";
        }
    }

    private static void writeTicket(File ticket, String id, String parent) throws IOException {
        try (DataOutputStream out = new DataOutputStream(new FileOutputStream(ticket))) {
            out.writeUTF(id);
            out.writeUTF(parent);
        }
    }

    private String uploadOnce(String parent, String title, long size, long taken, File ticket, ChunkSource source) throws IOException {
        String mime = "application/octet-stream";
        String id = readTicket(ticket, parent);
        long offset = id.isEmpty() ? -1 : received(id, size);
        if (offset < 0) {
            JSONObject open = new JSONObject();
            put(open, "parent_node", parent);
            put(open, "size", size);
            put(open, "mime", mime);
            JSONObject session = openUpload(open, title);
            id = session.optString("upload_id", "");
            if (!id.matches("[a-zA-Z0-9_-]+")) throw new IOException("The site did not start the upload");
            offset = 0;
            if ("direct".equals(session.optString("mode"))) {
                sendDirect(session, title, mime, size, source);
                offset = size;
            } else if ("chunked".equals(session.optString("mode"))) writeTicket(ticket, id, parent);
            else throw new Refused("Unknown storage mode");
        }
        String path = DRIVE + "uploads/" + encode(id);
        while (offset < size) {
            byte[] chunk = source.read(offset, (int) Math.min(CHUNK_BYTES, size - offset));
            long received = data(call("PUT", path + "/chunk?offset=" + offset, chunk, "application/octet-stream")).optLong("received", -1);
            if (received != offset + chunk.length || received > size) throw new IOException("The site lost part of the upload");
            offset = received;
        }
        JSONObject finish = new JSONObject();
        put(finish, "parent_node", parent);
        put(finish, "title", title);
        SimpleDateFormat utc = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US);
        utc.setTimeZone(TimeZone.getTimeZone("UTC"));
        put(finish, "content_modified", utc.format(new Date(taken)));
        JSONObject node = data(call("POST", path + "/finish", finish.toString(), JSON));
        String result = node.optString("name", "");
        if (result.isEmpty() || !parent.equals(node.optString("parent_node")) || !title.equals(node.optString("title"))
                || size != node.optLong("size", -1)) throw new Rejected("Unexpected encrypted file response");
        return result;
    }

    private JSONObject openUpload(JSONObject open, String filename) throws IOException {
        put(open, "filename", filename);
        return data(call("POST", DRIVE + "uploads", open.toString(), JSON));
    }

    private void sendDirect(JSONObject session, String name, String mime, long size, ChunkSource source) throws IOException {
        JSONObject fields = session.optJSONObject("fields");
        String boundary = "photos" + UUID.randomUUID().toString().replace("-", "");
        ByteArrayOutputStream head = new ByteArrayOutputStream();
        if (fields != null) {
            java.util.Iterator<String> keys = fields.keys();
            while (keys.hasNext()) {
                String key = keys.next();
                if (!key.matches("[a-zA-Z0-9_.-]+") || key.equalsIgnoreCase("file")) throw new Refused("Invalid storage fields");
                writeText(head, "--" + boundary + "\r\nContent-Disposition: form-data; name=\"" + key + "\"\r\n\r\n" + fields.optString(key) + "\r\n");
            }
        }
        String type = mime == null || mime.isEmpty() ? "application/octet-stream" : mime;
        writeText(head, "--" + boundary + "\r\nContent-Disposition: form-data; name=\"file\"; filename=\"" + name.replace("\"", "") + "\"\r\nContent-Type: " + type + "\r\n\r\n");
        byte[] tail = ("\r\n--" + boundary + "--\r\n").getBytes(StandardCharsets.UTF_8);
        HttpURLConnection connection = SecureTransport.open(session.optString("url"));
        connection.setRequestMethod("POST");
        connection.setDoOutput(true);
        connection.setRequestProperty("Content-Type", "multipart/form-data; boundary=" + boundary);
        checkAccount();
        connection.setFixedLengthStreamingMode(head.size() + size + tail.length);
        try (OutputStream out = connection.getOutputStream()) {
            head.writeTo(out);
            for (long offset = 0; offset < size; offset += CHUNK_BYTES) {
                checkAccount();
                out.write(source.read(offset, (int) Math.min(CHUNK_BYTES, size - offset)));
            }
            out.write(tail);
        }
        Response response = Response.read(connection);
        checkAccount();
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

    interface ChunkSource { byte[] read(long offset, int length) throws IOException; }

    private JSONObject call(String method, String path, Object body, String contentType) throws IOException {
        ensureFresh();
        Response response = send(method, path, body, contentType);
        if (response.status == 401) {
            refresh();
            response = send(method, path, body, contentType);
        }
        if (response.status == 429) throw new ServerError(429);
        if (response.status == 413) throw new StorageFull(serverMessage(response));
        if (response.status == 400 || response.status == 415 || response.status == 417 || response.status == 422) throw new Rejected(serverMessage(response));
        if (response.status >= 500) throw new ServerError(response.status);
        if (response.status == 409) throw new Conflict(serverMessage(response));
        if (response.status >= 400) throw new Refused(serverMessage(response));
        try { return new JSONObject(response.body.isEmpty() ? "{}" : response.body); } catch (JSONException e) { throw new IOException(e); }
    }

    private HttpURLConnection authenticated(String method, String path) throws IOException {
        HttpURLConnection connection = SecureTransport.open(site + path);
        connection.setRequestMethod(method);
        synchronized (BackupStore.class) {
            checkAccount();
            connection.setRequestProperty("Authorization", "Bearer " + store.accessToken());
        }
        return connection;
    }

    private Response send(String method, String path, Object body, String contentType) throws IOException {
        HttpURLConnection connection = authenticated(method, path);
        connection.setRequestProperty("Accept", "application/json");
        connection.setRequestProperty("Connection", "close");
        if (body != null) {
            byte[] bytes = body instanceof byte[] ? (byte[]) body : ((String) body).getBytes(StandardCharsets.UTF_8);
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", contentType);
            connection.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream out = connection.getOutputStream()) { out.write(bytes); }
        }
        Response response = Response.read(connection);
        checkAccount();
        return response;
    }

    private void ensureFresh() throws IOException {
        if (!store.signedIn()) throw new SignedOut();
        if (store.expiresAt() - System.currentTimeMillis() < 60_000) refreshIfExpiring();
    }

    private synchronized void refreshIfExpiring() throws IOException {
        if (store.expiresAt() - System.currentTimeMillis() < 60_000) refresh();
    }

    private synchronized void refresh() throws IOException {
        String form;
        String sent;
        synchronized (BackupStore.class) {
            checkAccount();
            sent = store.refreshToken();
            form = "grant_type=refresh_token&refresh_token=" + encode(sent) + "&client_id=" + encode(store.clientId());
        }
        Response response = postForm(site + TOKEN, form);
        checkAccount();
        if (response.status >= 500) throw new ServerError(response.status);
        try {
            JSONObject data = new JSONObject(response.body);
            if (response.status == 429) throw new IOException("The site is busy");
            synchronized (BackupStore.class) {
                checkAccount();
                if (!sent.equals(store.refreshToken())) return;
                if (response.status >= 400 || !data.has("access_token")) {
                    store.signOut();
                    throw new SignedOut();
                }
                store.saveTokens(data.getString("access_token"), data.optString("refresh_token", store.refreshToken()), data.optLong("expires_in", 3600));
            }
        } catch (JSONException e) {
            throw new IOException("The site sent an unexpected answer");
        }
    }

    static void revoke(String site, String clientId, String refreshToken) {
        try {
            postForm(site + "/api/method/frappe.integrations.oauth2.revoke_token",
                "token=" + encode(refreshToken) + "&token_type_hint=refresh_token&client_id=" + encode(clientId));
        } catch (IOException ignored) {
        }
    }

    private static Response postForm(String url, String form) throws IOException {
        HttpURLConnection connection = SecureTransport.open(url);
        connection.setRequestMethod("POST");
        connection.setReadTimeout(30_000);
        connection.setDoOutput(true);
        connection.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
        try (OutputStream out = connection.getOutputStream()) { out.write(form.getBytes(StandardCharsets.UTF_8)); }
        return Response.read(connection);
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
            if (status >= 300 && status < 400) {
                connection.disconnect();
                throw new Refused("Unexpected redirect");
            }
            InputStream stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            if (stream != null) {
                byte[] buffer = new byte[8192];
                int read;
                while ((read = stream.read(buffer)) > 0) {
                    if (out.size() + read > 1024 * 1024) {
                        stream.close();
                        connection.disconnect();
                        throw new IOException("Response too large");
                    }
                    out.write(buffer, 0, read);
                }
                stream.close();
            }
            connection.disconnect();
            return new Response(status, out.toString(StandardCharsets.UTF_8.name()));
        }
    }
}
