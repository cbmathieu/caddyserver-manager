# Manage Caddyfile snippets

Administrators and superusers have a **Snippets** item in the sidebar. It lists,
creates, edits and deletes reusable `.caddy` files. Other roles cannot access
the API, even when calling it directly.

1. Choose **New snippet**, enter `security_headers.caddy`, and save directives:

   ```caddyfile
   header {
       X-Content-Type-Options nosniff
       Referrer-Policy strict-origin-when-cross-origin
   }
   ```
2. Select **Copy import**. Paste the resulting directive inside a site's
   **Custom** configuration, before its backend directives. For example:

   ```caddyfile
   import "/data/snippets/security_headers.caddy"
   reverse_proxy app:8080
   ```
3. Apply the affected site configuration from the manager when ready.

Saving or deleting a snippet does **not** reload Caddy. Files are stored as text;
their Caddyfile syntax and imports are checked when the site is adapted. If any
Custom site fails adaptation, the manager refuses to apply the generated
configuration instead of silently omitting that site's routes. Errors from a
manual reload are reported by the existing reload endpoint.

Remove or update a site's imports before deleting a snippet it uses. Snippets
can depend on other snippets or import arguments, so they cannot all be
validated meaningfully outside their site context. The screen does not manage
named `(snippet)` blocks inside a global Caddyfile; use the existing code editor
for those. Files are limited to 64 KiB, named with 1–64 letters, digits,
underscores or hyphens followed by `.caddy`. Subdirectories, symbolic links and
special files are excluded.

## Docker and native Caddy

`SNIPPETS_DIR` defaults to `/data/snippets` in container mode, covered by the
existing persistent `/data` volume. No Docker socket or host root mount is
needed. Newly created files are readable by Caddy; existing file restrictions
are retained when editing.

For native Caddy, the default is `/etc/caddy/snippets`. The service account needs
directory write permission to create, atomically replace or delete files, and
the Caddy account needs permission to traverse the directory and read them.
Grant access to this directory only.

Hydrogene's current deployment is an older image with a read-only `/etc/caddy`
mount and a local external-mode overlay. This PR does not deploy changes there.
When upgrading, port the snippets router into that overlay and mount the
snippets directory separately with write access, preserving the other mounts:

```yaml
environment:
  SNIPPETS_DIR: /etc/caddy/snippets
volumes:
  - /etc/caddy:/etc/caddy:ro
  - /etc/caddy/snippets:/etc/caddy/snippets:rw
```

Both Caddy and the manager must see snippets at the same path for the copied
imports to work. A read-only directory produces a clear API error; the manager
does not change host permissions. Include the directory in backups alongside
site configuration. Existing Hydrogene system backups include `/etc/caddy`.

## API

All endpoints require the application's JWT and an administrator/superuser role.

| Request | Purpose |
| --- | --- |
| `GET /api/snippets` | Directory, file names and size limit |
| `POST /api/snippets` with `{name, content}` | Create without overwriting an existing file |
| `GET /api/snippets/:name` | Content, content ETag and import directive |
| `PUT /api/snippets/:name` with `{content}` and `If-Match` | Update the version previously read |
| `DELETE /api/snippets/:name` with `If-Match` | Delete the version previously read |

Missing preconditions return 428, stale content returns 412, duplicate creation
returns 409 and denied roles return 403. Responses use `Cache-Control: no-store`.
Writes are serialized inside the process and published with an atomic rename
(or a non-replacing hard link for creation). Filesystem changes made externally
are detected when checking the content ETag; avoid concurrent external writers
during the final filesystem replacement. This is not a distributed file lock.
