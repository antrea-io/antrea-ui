# Frontend Plugins

Antrea UI supports loading frontend plugins at runtime, without rebuilding
the `antrea-ui-frontend` image. A plugin adds its own page and sidebar entry
to the UI. The mechanism is modeled on
[Headlamp's plugin system](https://headlamp.dev/docs/latest/development/plugins/getting-started):
a plugin is a self-contained JS bundle plus a manifest, discovered and
loaded by the host app at runtime instead of being compiled in. See
[`plugins/examples/pod-counter`](../plugins/examples/pod-counter) for a
complete, minimal example.

## How it works

A plugin bundle can come from either of two sources, watched at the same
time if both are enabled: a labeled Kubernetes `ConfigMap`, or a
subdirectory of a filesystem directory the backend is pointed at
(`plugins.directory`). Both are disabled by default and described below; if
a plugin name is delivered by both, the ConfigMap wins and the directory
copy is dropped (and logged).

1. A plugin is delivered as a Kubernetes `ConfigMap`, in the namespace the
   backend watches for plugins (`plugins.namespace`; empty, the default,
   disables this source entirely), labeled to match `plugins.labelSelector`
   (default: `ui.antrea.io/plugin=true`). Its `data` holds `manifest.json`
   (small and human-readable, so `kubectl get configmap -o yaml` shows it
   directly); everything else the manifest references — the entry file, and
   for a federation remote, `remoteEntry` plus every file it names — is
   zipped into one `bundle.zip` key under `binaryData` (or, for a bundle too
   large for a ConfigMap, downloaded instead - see "Downloading the bundle").

   A single archive rather than one ConfigMap key per file for two reasons:
   a `data`/`binaryData` key name can't contain `/` at all (rejected by the
   apiserver), so a plugin with subdirectory-nested assets (e.g. Angular's
   `assets/` convention — images, i18n locale files, anything referenced by
   a relative runtime URL rather than pulled into the JS module graph)
   couldn't be represented as flat keys; and validating/serving one archive
   is simpler than juggling an arbitrary key set. See "The manifest" below
   for the exact layout.

   The chart only renders the `Role`/`RoleBinding` this requires when
   `plugins.namespace` is set — with the default empty value, the source is
   off and antrea-ui's ServiceAccount gets no ConfigMap access at all. The
   RBAC granted (`get`/`list`/`watch` on ConfigMaps) covers every ConfigMap
   in that namespace, not just labeled plugin ones — the backend's watch
   asks the API server for labeled ConfigMaps only, but RBAC cannot express
   a label filter, so the grant itself cannot be narrowed. Since antrea-ui
   is commonly installed into `kube-system`, which can host other,
   unrelated, more sensitive ConfigMaps, set `plugins.namespace` to a
   dedicated namespace rather than the release namespace. If that namespace
   differs from the release namespace, whoever runs `helm install`/`upgrade`
   needs permission to create a `Role`/`RoleBinding` there too — the chart
   can't grant permissions outside its own release namespace.
   `plugins.maxConfigMapPlugins` (default 10) caps how many
   distinct ConfigMap-backed plugins the backend will track at once — a new
   plugin past the cap is rejected and logged, though updates to an
   already-tracked one are never blocked by it. `plugins.maxBundleBytes`
   (default 10MiB, shared with the directory source below) separately caps
   how much a single plugin's `bundle.zip` may decompress to in total, once
   extracted to disk (see below): the ConfigMap's own ~1MiB etcd size limit
   only bounds the compressed bytes, not what they decompress to, so
   without this a small, maliciously high-ratio archive (a "zip bomb")
   could still exhaust the backend's disk. A `ConfigMap` update that
   doesn't actually change its contents (same
   `resourceVersion` — most commonly the informer replaying its cache after
   a watch reconnect) is a no-op: the backend skips re-extracting a
   `bundle.zip` it's already extracted.

   Alternatively, a plugin can be delivered from a plain filesystem
   directory instead of a `ConfigMap`: set `plugins.directory` (or the
   `ANTREA_UI_PLUGINS_DIRECTORY` env var) to a path, and put each plugin in
   its own immediate subdirectory there, e.g.
   `<plugins.directory>/pod-counter/manifest.json` and
   `<plugins.directory>/pod-counter/bundle.zip` — the same manifest.json +
   bundle.zip layout as the ConfigMap source, just as two files instead of
   a `data`/`binaryData` key each. This needs no RBAC and no cluster
   round-trip, which is why it's the easiest way to iterate on a plugin
   locally (see "Trying it locally" below); it's also there as a fallback
   if a deployment's plugins outgrow a `ConfigMap`'s 1MiB cap, backed by
   whatever shared volume the deployment wires up between the backend Pod
   and whoever writes the plugin bundle there - the Helm chart's
   `plugins.directory` value sets the path, while the volume itself (a
   `hostPath`, a `PVC`, ...) is mounted via the chart's generic
   `extraVolumes`/`backend.extraVolumeMounts` values. `plugins.maxDirectoryPlugins`
   (default 10) caps this source the same way `plugins.maxConfigMapPlugins`
   caps the ConfigMap one, with one difference: a directory plugin rejected
   for being past the cap is only retried on its own next filesystem event,
   so it can stay rejected indefinitely after capacity frees up elsewhere
   (e.g. another plugin's directory is removed) unless that plugin's own
   files change, or the whole watched directory disappears and comes back
   — a ConfigMap past the cap doesn't have this gap, since a watch
   reconnect relists every ConfigMap and retries it regardless. A plugin
   name can only come from one source at a
   time — if both a `ConfigMap` and a directory declare the same `name`,
   the `ConfigMap` wins and the directory copy is dropped (and logged).
2. The Go backend watches ConfigMaps matching that label, and the
   `plugins.directory` path if set (see [`pkg/plugins`](../pkg/plugins) and
   [`pkg/server/api/plugins.go`](../pkg/server/api/plugins.go)), and serves
   the merged result, unauthenticated, at `GET /api/v1/plugins/index.json`
   (the merged list of manifests) and `GET /api/v1/plugins/<name>/<file>`
   (any file inside that plugin's `bundle.zip`, from either source — `file`
   may itself contain `/`, e.g. `assets/logo.png`). Either source can be
   created, updated, or deleted at any time — the backend picks up the
   change immediately, with no antrea-ui restart. Both routes are served
   with `Cache-Control: no-store` for exactly that reason. If a plugin's
   entry file is itself already gzip-compressed inside `bundle.zip` (worth
   doing once bundled with dependencies — detected by its magic number, no
   manifest changes needed), the backend passes it through as-is with
   `Content-Encoding: gzip` rather than decompressing and re-serving it.

   Both sources extract each plugin's `bundle.zip` to a local scratch
   directory (under the backend's `/tmp`) and serve files straight from
   there, rather than holding them in memory — decoding an entire
   (potentially large) bundle into memory on every reload would otherwise
   be an unbounded cost, and it's what lets both sources share the same
   extraction, size-limit, and
   path-traversal logic. This means **the backend needs a writable `/tmp`**
   for plugins to work at all, ConfigMap-sourced ones included — if you run
   the backend with `readOnlyRootFilesystem: true`, mount a small `emptyDir`
   at `/tmp` yourself via the chart's generic
   `extraVolumes`/`backend.extraVolumeMounts` values. A plugin's bundle is
   extracted to a temporary directory first, then that directory is
   renamed into its final place, so a request racing a reload never sees
   a partially-extracted plugin — but since a rename can't atomically
   replace an existing, non-empty directory, the final directory is
   removed just before the rename, leaving a brief window where it
   doesn't exist at all; a request racing a reload in that window gets a
   404 rather than either version. The directory source's own extraction is
   bounded by that same `plugins.maxBundleBytes` — a plugin directory
   carries about as much trust as a plugin ConfigMap, so there's no reason
   for the two to have separate limits, and a plugin directory has no
   equivalent to a `ConfigMap`'s etcd size cap at all, making this the only
   thing bounding its decompressed size (it does not cap the number of
   entries in a bundle). On this source the same value additionally bounds
   `bundle.zip`'s own *compressed* size: the backend copies the archive into
   its own scratch directory before verifying and extracting it (see
   "Signature verification" below), and an archive already larger than the
   budget is rejected before any of it is verified or extracted — the copy
   itself stops at the budget, so an oversized archive costs at most that
   many bytes of scratch space, not its full size. Both the extraction
   step and file serving clamp a
   `../`-style path (in an archive entry name, or in a
   request path) into the plugin's own directory instead of rejecting it
   outright — the same technique `net/http.Dir` uses — so it can never
   escape that directory, but it does still land somewhere inside it
   rather than being refused.
3. On load, Antrea UI fetches `/api/v1/plugins/index.json` and `import()`s
   each plugin's JS module at runtime — the code doesn't need to exist when
   the frontend is built. See [`plugins.ts`](../client/web/antrea-ui/src/plugins.ts).
4. Each module registers a [Lit](https://lit.dev) custom element via
   `customElements.define(...)`, same as `@antrea/ui-components` does for
   Antrea UI's own pages, and tells the host about it by calling one of
   `@antrea/ui-plugin-sdk`'s `registerX()` functions — `registerRoute` and
   `registerSidebarEntry` for a whole new page, or one of the "Extending an
   existing page" functions below to extend one Antrea UI already ships.
   This is modeled on
   [Headlamp's plugin registry](https://headlamp.dev/docs/latest/development/plugins/functionality/).

## Signature verification

By default, anything that can write a labeled ConfigMap in
`plugins.namespace`, or write into `plugins.directory`, gets arbitrary
JavaScript executed in every Antrea UI user's browser session: the only
gates are structural (manifest schema, zip-slip clamping, a decompressed
size budget). Optionally, the backend can additionally require every plugin
to be signed by one of a set of keys the operator trusts, and refuse to load
anything else. Read "What it does not protect against" below before relying
on it: when `plugins.namespace` is the release namespace, it protects
against much less than it appears to.

Verification is entirely backend-side: a rejected plugin never reaches
`/api/v1/plugins/index.json` and its files never resolve, so the frontend
needs no awareness of it.

### What is signed, and why the manifest

The **signed manifest is the root of trust**. A plugin gains two artifacts:

- a `bundleSha256` field in `manifest.json`, the hex SHA-256 of `bundle.zip`
  exactly as delivered;
- a detached signature over `manifest.json`'s exact bytes, delivered
  alongside it (a third ConfigMap key, or a third file in the plugin
  directory). For OpenPGP, the only signature type supported today, that is
  `manifest.json.asc`, an ASCII-armored signature. Dots are legal in a
  ConfigMap key, same as `manifest.json` itself.

Only `manifest.json` is signed; `bundle.zip` is authenticated transitively,
through the digest in that signed manifest. Signing the bundle instead would
leave the manifest tamperable, and the manifest is not inert: `entry`
decides *which* file inside the signed bundle actually executes, `name`
decides which plugin this one shadows or replaces, and `federation.routes`
claims route paths and sidebar labels. Signing the manifest covers all of
that, keeps it human-readable in `kubectl get configmap -o yaml` with the
digest visible in it, and needs one signature file per plugin.

Each signature type has its own signature file, so a plugin can carry
signatures of several types side by side, and a future type can be added
without changing how existing plugins are signed.

### What is accepted and what is rejected

| trusted keys configured | signature | `bundleSha256` | result |
| --- | --- | --- | --- |
| no | — | absent | load (the default behavior) |
| no | — | present, matches | load |
| no | — | present, mismatch | **reject** |
| yes | missing | — | **reject** |
| yes | present, verifies against no trusted key | — | **reject** |
| yes | verifies against a trusted key | absent | **reject** |
| yes | verifies against a trusted key | mismatch | **reject** |
| yes | verifies against a trusted key | matches | load |

A few rules the table implies but doesn't spell out:

- With several trusted keys, a signature verifying against **any one** of
  them is enough. The backend logs which one when it loads the plugin
  (`verifiedBy`).
- With no trusted key configured, signature files are **ignored entirely**:
  not read, not an error. There is nothing to verify them against. Only
  `bundleSha256` is honored in that mode.
- `bundleSha256`, when present, must be exactly 64 hex characters (either
  case). Anything else (wrong length, non-hex, a `sha256:` prefix) is a
  **rejection**, not a "treat as absent", so a typo can't silently downgrade
  a plugin to unverified.

The signing key must be valid **at the time the plugin is loaded**: neither
expired nor revoked. This is stricter than OpenPGP's usual rule, which
accepts a signature made while the key was still valid: that time is
written into the signature by the signer, so anyone holding an expired key
could backdate one. Here, a key's expiry really does stop it being trusted.
If a signer extends their key's expiry, re-export it into the key file (see
below), replacing the old export: the plugins it signed verify again.
Revocation is honored only as far as the configured key file itself carries
it; there is no keyserver or OCSP-style lookup.

A rejection is loud (an error in the backend's log, `skipping invalid
plugin ConfigMap` / `skipping invalid plugin directory`, with the specific
reason) and never silent.

### What it does not protect against

- **Anyone who can write ConfigMaps in the release namespace.** The
  backend's own configuration (the `antrea-ui-backend` ConfigMap, which is
  where `plugins.signature` ends up), the nginx configuration
  (`antrea-ui-nginx`) and the trusted key ConfigMaps all live in Antrea UI's
  release namespace. Whoever can write ConfigMaps there can turn
  verification off or swap in their own key, effective at the next Pod
  restart (a rollout, an eviction, a node drain). Verification only
  protects against whoever writes plugin ConfigMaps once `plugins.namespace`
  is set to a separate, dedicated namespace, and those writers have no
  write access to the release namespace. The chart prints a warning when
  verification is enabled with `plugins.namespace` set to the release
  namespace.
- **Replaying an older signed plugin.** Nothing ties a signature to a plugin
  version or to a cluster: any manifest a trusted key has ever signed keeps
  loading, together with its bundle, for as long as that key is trusted.
  Someone who can write plugin ConfigMaps (or into `plugins.directory`) can
  therefore reinstall an older signed version, for instance one with a known
  vulnerability, or a plugin signed for another deployment that trusts the
  same key. The only way to withdraw what a key signed is to stop trusting
  it: let it expire, revoke it in the key file, or remove it from the key
  file. Use signing keys dedicated to plugins, trusted only by the
  deployments that should run everything they sign.

### Accepted OpenPGP algorithms

The backend only accepts OpenPGP keys and signatures that use:

- **keys**: EdDSA (Ed25519, Ed448), ECDSA on NIST P-256, P-384 or P-521, or
  RSA of **at least 3072 bits**. DSA, ElGamal, Brainpool and secp256k1 keys
  are refused.
- **hashes**: SHA-256, SHA-384, SHA-512, SHA3-256 or SHA3-512, both for the
  plugin's signature and for the self-signatures inside the trusted key.
  SHA-1 and SHA-224 are refused.

GnuPG's defaults satisfy this (Ed25519 since GnuPG 2.3, RSA-3072 before
that, with SHA-512 signatures). A trusted key that can't sign under these
rules fails the backend at startup, naming the key, rather than loading and
then rejecting everything it signs. The most likely cause is a key created
by an old GnuPG version, whose self-signatures use SHA-1: `gpg
--quick-set-expire <fingerprint> <expiry>` re-signs them with the current
default, after which the key can be exported again.

### Enabling it

Each trusted key file goes in a ConfigMap you create yourself, in Antrea
UI's **release namespace**: the backend Pod can only mount ConfigMaps from
its own namespace, so not in `plugins.namespace` when that is set to
another one. The chart deliberately doesn't create it, since a trust anchor
doesn't belong in `values.yaml`:

```bash
gpg --armor --export <your-signing-key> > public-key.asc
kubectl create configmap antrea-ui-plugin-keys -n <release-namespace> \
  --from-file=public-key.asc=public-key.asc
```

Then list it under `plugins.signature.trustedKeys` and enable verification:

```yaml
plugins:
  signature:
    enabled: true
    trustedKeys:
      - name: antrea            # a DNS-1123 label, unique within the list
        type: openpgp
        configMap:
          name: antrea-ui-plugin-keys
          key: public-key.asc
```

The chart mounts each ConfigMap read-only at `/app/plugin-keys/<name>/` and
lists its key file in the backend's `plugins.signature.trustedKeys`
configuration (`name`, `type`, and the `file` path). Enabling verification
with an empty `trustedKeys` list fails the Helm render. The reverse, a
`trustedKeys` list with `enabled` left at `false`, renders but ignores the
keys, so the chart prints a warning: plugins then load unverified.

There are two ways to trust more than one key, and both are how a
deployment rotates keys without a window where plugins fail to load: add the
new key before retiring the old one.

- **Several keys in one key file.** Either a single export of several keys
  (`gpg --armor --export <old-key> <new-key>`) or several exports appended
  one after the other works; every armored block in the file is read. Each
  key may appear only once, though: to update a key already in the file (to
  extend its expiry or add its revocation), replace its export rather than
  appending a new one. A key file holding the same key twice fails the
  backend at startup, since only the first copy would ever be used and a
  revocation in a later one would be silently ignored.
- **Several `trustedKeys` entries**, each with its own ConfigMap. Better
  suited to independent signers (a vendor, another team), who can then each
  own their key's ConfigMap, and which the backend's log tells apart by
  name.

Trusted keys are read once at startup, so a changed key ConfigMap takes a
backend restart to take effect.

A missing or malformed key file, including a key ConfigMap that was never
created, and an unknown `type`, **fail the backend at startup**
(CrashLoopBackOff, with the reason in its log) rather than quietly serving a
UI with no plugins, which is indistinguishable from "no plugins installed"
unless someone reads the logs. A key ConfigMap created in the wrong
namespace counts as never created. One case is not caught at startup: a key
file whose keys have all expired or been revoked loads fine, and the backend
then rejects every plugin, logging why for each one.

### Packaging a signed plugin

The order matters: the digest has to be written into `manifest.json`
*before* `manifest.json` is signed. Sign first and you get a plugin that
looks well-formed and fails verification at load time, because the
manifest's `bundleSha256` sits outside what the signature covers.
[`hack/sign-plugin.sh`](../hack/sign-plugin.sh) does both steps in the right
order, on a built plugin directory (a `manifest.json` plus a `bundle.zip` —
exactly what the example plugin's `npm run build` produces):

```bash
cd plugins/examples/pod-counter
npm install && npm run build
../../../hack/sign-plugin.sh dist/            # or: ... dist/ <gpg-key-id>
```

It's idempotent: re-running it on an already-signed directory re-computes
the digest and overwrites the signature.

Note that the signature covers `manifest.json`'s **exact bytes**. `kubectl
create configmap --from-file` preserves them, but hand-editing a plugin
ConfigMap with `kubectl edit` — which may reflow the YAML or drop a trailing
newline — will break the signature. Rebuild and re-sign instead.

### When an already-loaded plugin stops verifying

The two sources differ here, and the difference is security-relevant:

- **ConfigMap**: a plugin whose ConfigMap is edited to carry a bad signature
  keeps serving its **last successfully verified** bundle until the
  ConfigMap is deleted. This is the general behavior for any failed
  re-parse, and it's the right outcome — the retained bytes are ones that
  did pass verification.
- **Directory**: a plugin directory that fails verification stops being
  served immediately, since any parse failure drops the tracked plugin
  outright.

### Upgrading an existing plugin ConfigMap

The single-`bundle.zip` layout above replaces an older one where every file a
plugin shipped was its own `data`/`binaryData` key, named after its path
inside the bundle. A ConfigMap built for that older layout has no
`bundle.zip` key at all, so after upgrading antrea-ui, the backend logs
`missing bundle.zip` for it and stops serving that plugin — there is no
automatic conversion. Rebuild the ConfigMap with the new layout (see "The
manifest" below and
[`plugins/examples/pod-counter`](../plugins/examples/pod-counter)): a
`manifest.json` `data` key plus a `bundle.zip` `binaryData` key holding
every other file the manifest references, zipped.

Every plugin's `manifest.json` must also declare `compatibleAntreaUI` (see
"The manifest" below). A plugin without it is dropped by the backend after the
upgrade, which logs `manifest is missing 'compatibleAntreaUI'`, until its
manifest is updated. Set it to the range of Antrea UI versions the plugin was
built and tested against. If the backend verifies plugin signatures, the
signature covers the manifest's bytes, so the updated manifest must be signed
again (see "Signature verification") and delivered together with its new
`manifest.json.asc`.

## The manifest

`manifest.json` is delivered on its own (a ConfigMap `data` key, or a file
next to `bundle.zip` in a plugin directory) — everything else it references
lives inside `bundle.zip`:

```json
{
  "name": "pod-counter",
  "version": "0.1.0",
  "entry": "index.js",
  "compatibleAntreaUI": "1.0.0-rc.1 || 1.0.0-rc.2"
}
```

| Field | Required | Description |
| --- | --- | --- |
| `name` | yes | Unique name; also the path segment used to serve the plugin, e.g. `/api/v1/plugins/<name>/`. |
| `version` | yes | Informational only. |
| `entry` | yes | Plugin's JS module filename; must be an entry in the same plugin's `bundle.zip`. Always eagerly `import()`-ed by the host at startup, for whatever page-extension registration the plugin's code performs (see below) — independent of `federation`. Required even for a plugin whose only page(s) are a `federation` remote with no other page-extension registration; such a plugin still needs a real ES module here, distinct from `federation.remoteEntry` — see below. |
| `compatibleAntreaUI` | yes | A [node-semver](https://github.com/npm/node-semver#ranges) range of the **full** Antrea UI versions, prerelease suffix included, that may load this plugin, e.g. `"1.0.0-rc.1 \|\| 1.0.0-rc.2"`. The backend accepts only a subset of that syntax: `\|\|`-separated sets of space-separated comparators (`<`, `<=`, `>`, `>=`, `=`, `^`, `~`, or none), each followed by a full `MAJOR.MINOR.PATCH[-prerelease]` version; x-ranges, `*`, hyphen ranges, partial versions, a `v` prefix and build metadata are not accepted, and the whole range is at most 256 characters. A manifest with this missing, empty or outside that grammar is rejected by the backend, dropping the whole plugin. The frontend then matches the range against its own build-time version with `semver.satisfies()` (default prerelease handling) *before* fetching any of the plugin's code; on a mismatch the plugin gets no route, sidebar entry or code fetch, and a banner names the plugin, the Antrea UI version and the supported range. The one exception is a frontend build with no valid version of its own, which skips the check. See "Version compatibility" below. |
| `bundleSha256` | no* | Hex SHA-256 of the plugin's `bundle.zip` as delivered (64 characters, compared case-insensitively). Verified whenever present, and **required** when the backend is configured with a plugin signing key — it is what makes the signature over `manifest.json` cover the bundle too. See "Signature verification" above. |
| `bundleSource` | no | `{"apiServer": {"path": "/apis/<group>/<version>"}}` or `{"http": {}}` (with the URL in the ConfigMap's `bundleURL` key) — where the backend downloads `bundle.zip` from, for a ConfigMap that ships no `bundle.zip` (see "Downloading the bundle" below). Requires `bundleSha256`. `http` can be turned off with `plugins.bundleSource.http.enabled`. Not supported for the plugin directory source. |
| `supportBundle` | no | `{apiServer: {path}, maxConcurrent?}`: a source of diagnostics that Antrea UI collects into its support bundles, served through the Kubernetes apiserver (typically by an APIService). `path` must be exactly `/apis/<group>/<version>`; Antrea UI appends `/supportbundles` to it and implements the protocol described in [supportbundle.md](supportbundle.md#the-source-protocol). `maxConcurrent` caps how many of Antrea UI's collections may be outstanding against the source at once (0, the default, means no limit; set 1 for a source that can only hold one bundle at a time, e.g. one that uses the same bundle name every time): see [Concurrent collections](supportbundle.md#concurrent-collections). An invalid `path` or a negative `maxConcurrent` rejects the plugin; a `supportBundle` with no variant this backend recognizes only skips the source. The plugin must grant `antrea-ui-admin` access to it: see [Support bundle sources](#support-bundle-sources). |
| `federation` | no | `{remoteEntry, routes: [{path, sidebarLabel, icon?, exposedModule, kind?, requires?}]}` — a [Native Federation](https://www.npmjs.com/package/@angular-architects/native-federation) remote (its own entry in `bundle.zip`, separate from `entry`) plus the whole-page routes/sidebar entries it serves, as data instead of registering them in code (see below). Antrea UI's own frontend has no module federation loader and ignores this field entirely (see `plugins.ts`); it's consumed by a separate, out-of-tree Angular-based host, which lazily loads a route's `exposedModule` out of `remoteEntry`, only once that route is actually visited. `kind` is `"component"` (the default) or `"routes"` — any other value is rejected, dropping the whole plugin (see below): `"component"` expects `exposedModule` to export a single page component; `"routes"` expects it to export a whole route tree the plugin owns end to end, letting it nest its own sub-paths and register its own route-level providers without the host knowing anything about them. Since a `"routes"` route owns every sub-path under its own `path`, no other route in the same manifest may fall under it (rejected the same way two routes with an identical `path` are); a route nested under it in a *different*, already-installed plugin's manifest is resolved the same way an identical `path` across plugins is (see below). |

`bundle.zip`'s own internal layout is entirely up to the plugin — a flat set
of files, or nested paths like `assets/logo.png` for anything referenced by
a relative runtime URL rather than pulled into the JS module graph (images,
i18n locale files, etc.) — the backend extracts/serves whatever structure
it finds, using each entry's own path (including any `/`) as the filename
in `GET /api/v1/plugins/<name>/<file>`.

For most plugins, that's the whole schema: the manifest only carries enough
for the host to fetch and `import()` the right file, and everything that
affects the UI (routes, sidebar entries, page extensions) is registered in
code, via `@antrea/ui-plugin-sdk`, so a plugin's actual shape is never split
between JSON and JS. `federation` is the one exception, for a plugin whose
page(s) are a module federation remote — deferring code execution until a
route is visited requires the host to know the route beforehand, which
requires it to be data rather than something only running the plugin's code
would reveal.

A manifest declaring `federation`:

```json
{
  "name": "policy-management",
  "version": "0.2.0",
  "entry": "index.js",
  "compatibleAntreaUI": "1.0.0-rc.1 || 1.0.0-rc.2",
  "federation": {
    "remoteEntry": "remoteEntry.json",
    "routes": [
      {
        "path": "/policies",
        "sidebarLabel": "Policy Management",
        "icon": "M0 0h16v16H0z",
        "exposedModule": "./PolicyManagementPage"
      }
    ]
  }
}
```

The backend refuses to load a plugin (logging why) if any of the following
don't hold — each is a case that would otherwise surface only as a broken
route or a silent skip once the plugin is already installed. A ConfigMap
that fails these checks on an update, rather than on first load, leaves the
previously loaded version in place until it's fixed or deleted; a plugin
directory does not have this fallback — an update that fails these checks
stops the plugin from being served at all until a subsequent update fixes
it:

- `federation.remoteEntry` must be an entry in the same plugin's
  `bundle.zip`, and must not be the same entry as `entry` — the host
  always `import()`s `entry` as a plain ES module, which a federation
  remote entry is not.
- `federation.routes` must be non-empty — a remote with nothing to mount is
  meaningless on its own.
- Each route needs `path`, `sidebarLabel`, and `exposedModule`.
- `requires`, if set, must be `{clusterAdmin?, namespaceScope?, resources?}`
  (see [Permission gating](#permission-gating)). `resources` is a non-empty
  array of queries or an object with exactly one of `allOf` and `anyOf`
  (`allOf` is not allowed beside `namespaceScope`), and every query needs a
  `resource` and a `verb`. Anything else drops the plugin, so a typo can't show
  a page meant for some users to everyone.
- `path` may not be the root path (`/`) or fall under a path nginx proxies
  straight to the backend (currently `api`, `auth`, e.g. `/api/v1/foo` or
  `/authors`) — the former collides with the host's own home page, the
  latter would install and navigate fine client-side, then 404 on a hard
  refresh or a direct link.
- `path` may not duplicate another route's `path` in the same manifest
  (leading/trailing/doubled slashes, and `.`/`..` segments, ignored when
  comparing).
- `kind`, if set, must be `"component"` or `"routes"` — anything else drops
  the whole plugin, not just the one route: every route plus `entry` is
  unloaded (or, on an update, the previously loaded version is silently kept
  in place), the same as any other manifest-level rejection in this list.

A route `path` colliding with another, already-installed plugin's route
`path` — or falling under another plugin's `"routes"`-kind route, which owns
its whole sub-tree just as it does within a single manifest — is a separate,
softer case, resolved once every ConfigMap/directory plugin is already
loaded rather than at parse time: whichever plugin's source sorts first
(ConfigMap before directory; by ConfigMap/directory name within a source —
the same order "How it works" describes for a plugin *name* collision)
keeps whatever it validly claimed. Which route is dropped depends on which
side sorts first: if the plugin declaring the `"routes"`-kind route sorts
first, the later plugin just loses the one route nested under it (and its
sidebar entry); if a plugin already claiming a path under that sub-tree
sorts first instead, the later plugin loses its whole `"routes"`-kind route
rather than just the nested one, since keeping it would let it claim a path
another plugin already owns. Either way, the losing plugin only loses that one
route (and its sidebar entry) from `GET /api/v1/plugins/index.json` — the
rest of its manifest, including `entry`, is unaffected. Only if every one
of a plugin's routes collides is the whole plugin dropped from the index,
the same resolution as two plugins declaring the same `name`.

### Support bundle sources

Antrea UI collects a plugin's `supportBundle` source as the `antrea-ui-admin`
ServiceAccount, whoever requested the bundle (see
[supportbundle.md](supportbundle.md#trust-model)). A plugin that declares one
must grant `antrea-ui-admin` access to it, with a ClusterRole labeled
`rbac.ui.antrea.io/aggregate-to-antrea-ui-admin: "true"` (the same
aggregation as in [Writing a plugin](#writing-a-plugin)), shipped by whoever
deploys the plugin:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: foo-supportbundle
  labels:
    rbac.ui.antrea.io/aggregate-to-antrea-ui-admin: "true"
rules:
  - apiGroups: ["foo.example.com"]
    resources: ["supportbundles"]
    verbs: ["create", "get", "delete"]
  - apiGroups: ["foo.example.com"]
    resources: ["supportbundles/download"]
    verbs: ["get"]
```

Requests reach the source as `antrea-ui-admin`, with user extras naming the
requester and the bundle (see [How a source authenticates Antrea
UI](supportbundle.md#how-a-source-authenticates-antrea-ui)). Forwarding those
extras relies on the extension apiserver honoring the extra headers prefix of
the `extension-apiserver-authentication` ConfigMap, which kubeadm and kind
configure.

## Downloading the bundle

A bundle too large for a ConfigMap (etcd caps an object at about 1MiB) can be
downloaded instead. The ConfigMap then holds only `manifest.json` (and its
signature, `manifest.json.asc`, when signature verification is on), with no
`bundle.zip` key, and the manifest's `bundleSource` names one of two transports:

- `apiServer`: an authenticated request to kube-apiserver, which proxies it to
  an aggregated API server the plugin's provider runs.
- `http`: a plain, unauthenticated request to an HTTP(S) URL, normally a
  Service the plugin's provider runs.

Both pin the bundle the same way: `bundleSha256` is required, and the download
is checked against it before it is opened. Both also need a positive
`plugins.maxBundleBytes` (the default is), which bounds the download as well as
the decompressed size; with 0, meaning unbounded, such a ConfigMap is rejected.
They differ in who may be contacted, with what credentials, and what must be
signed:

| | `apiServer` | `http` |
|---|---|---|
| Destination | the API server the backend is configured with; the manifest picks only the API group and version | the URL in the ConfigMap's `bundleURL` key |
| Credentials sent | the **antrea-ui ServiceAccount**'s token, to kube-apiserver only, which forwards the authenticated identity to the aggregated API server | none |
| Needs RBAC for antrea-ui | yes, for the bundle resource | no |

```json
{
  "name": "my-plugin",
  "version": "1.2.3",
  "entry": "index.js",
  "compatibleAntreaUI": "1.0.0-rc.1 || 1.0.0-rc.2",
  "bundleSha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  "bundleSource": {
    "apiServer": {
      "path": "/apis/ui.example.com/v1"
    }
  }
}
```

or, for `http`:

```json
{
  "name": "my-plugin",
  "version": "1.2.3",
  "entry": "index.js",
  "compatibleAntreaUI": "1.0.0-rc.1 || 1.0.0-rc.2",
  "bundleSha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  "bundleSource": {
    "http": {}
  }
}
```

with the URL as a separate key of the same ConfigMap:

```yaml
data:
  manifest.json: ...
  bundleURL: http://my-plugin-bundles.my-plugin-system.svc:8080/bundles/e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
```

The URL is not in the manifest because it depends on where the plugin is
installed (the namespace of the Service, say), while the manifest is built, and
signed, once. Changing it needs no signing key, and cannot change which bundle
is accepted, since the digest does that. It must be an absolute `http` or
`https` URL with a host, and no credentials or fragment. The backend does not
add the digest to it, so the URL has to name the bundle the digest is for, for
instance by ending in the digest, which is also what lets a server tell which
bundle a request is for during a rolling upgrade.

When the ConfigMap appears or changes, the backend:

1. Verifies the signature over the manifest, when signature verification is
   enabled (`plugins.signature`). A missing or invalid signature means nothing
   is downloaded. Without verification, the manifest loads unsigned, as a
   plugin with an inline `bundle.zip` does.
2. Validates the manifest. `bundleSha256` is required, and exactly one of
   `apiServer` and `http` must be set. An `apiServer` `path` must be exactly
   `/apis/<group>/<version>`, so the backend can only request the `download`
   subresource of a `uipluginbundles` object of an aggregated API group. The
   request always goes to the API server the backend is configured with: the
   manifest picks the group and version, never the host. For `http`, the
   ConfigMap's `bundleURL` is validated as above, and the manifest is rejected
   if `plugins.bundleSource.http.enabled` is false.
3. Sends a `GET`. For `apiServer` that is
   `GET <path>/uipluginbundles/<bundleSha256>/download` to kube-apiserver, as
   the **antrea-ui ServiceAccount**; the resource and the digest are appended
   by the backend, so the digest appears once. For
   `http` it is `GET <bundleURL>`, with no credentials of any kind. Redirects
   are not followed in either case, and the request has a deadline of two
   minutes.
4. Rejects a download larger than `plugins.maxBundleBytes`, checks its
   SHA-256 against `bundleSha256`, and only then extracts it. The digest is
   computed over a private copy of the download, which is also what is
   extracted. `plugins.maxBundleBytes` also caps the decompressed size, as
   for every other bundle.

A response other than 2xx is an error that reports only its status. The
response body is never read or logged, and the URL is not repeated in errors or
logs, as it may hold a secret.

A new `bundleSha256` in the ConfigMap is what triggers a new download; an edit
that leaves it unchanged (a new `bundleURL` included) reuses the bundle already
extracted. The backend never polls the bundle server. A connection error, a 404
(during a rolling upgrade, a replica may not have the new digest yet), a 5xx, a
401/403, a response over the size limit, a digest mismatch and a failure to
write the bundle to the local disk are all retried, with no attempt limit, with
a jittered backoff from about 1s up to about 1min. A missing or invalid
signature, a malformed manifest or `bundleURL`, or a bundle that matches its
digest but is not a valid archive, or decompresses past the size limit, is not
retried until the ConfigMap changes. While a download of a new
version keeps failing, the previous version keeps being served; after an
antrea-ui restart the plugin is absent until its first download succeeds.

### Who can make the backend send a request

Whoever can write ConfigMaps in the plugin namespace decides where the backend
sends a bundle request: no destination is off limits for `http`, while
`apiServer` is limited to the `download` subresource of `uipluginbundles` in an
aggregated API group, a path the ServiceAccount's RBAC must allow. Neither the
digest nor the signature changes that, as they decide what is accepted, not
whether a request is sent. Where `http` is not needed, turn it off with
`plugins.bundleSource.http.enabled: false`. In particular, `bundleURL` is not
signed, so even with signature verification on, a writer can point an
existing, validly signed manifest at a different destination, though not make
the backend accept a bundle other than the one the manifest's digest names. So
keep write access to the plugin namespace to trusted installers, and use
network policy to limit what antrea-ui can reach where that matters. A
manifest with `apiServer` has the group and version covered by the signature,
which an `http` URL cannot offer.

Plain `http` is enough for the integrity of what is installed, as the digest
reaches the backend through the Kubernetes API and the whole response is
checked against it. It does not hide the bundle from someone on the network
path, nor keep them from stopping the download; use an `https` URL if that
matters. An `https` URL is verified against the system roots.

### What the HTTP server has to provide

A `GET` on the `bundleURL` that returns `bundle.zip` with a 200, or any other
status while it doesn't have it (a replica without the digest yet during a
rolling upgrade, say), which the backend retries. Nothing else: no
authentication, no Kubernetes API. Where the cluster restricts traffic with
network policy, antrea-ui needs egress to the server, and the server needs
ingress from antrea-ui.

### What the aggregated API server has to provide

- A `uipluginbundles` resource in the manifest's group and version, with
  objects named by digest. Its `download` subresource,
  `GET <path>/uipluginbundles/<sha256>/download`, returns `bundle.zip` (or 404
  if the replica does not have that digest). The resource must accept a
  64-character hexadecimal name. The bundle is a subresource because resources
  exposed through aggregation have to be standard Kubernetes objects.

  The `download` subresource is all Antrea UI requests. Serving the objects
  themselves is recommended but optional: `GET <path>/uipluginbundles/<sha256>`
  returning a standard Kubernetes object, and `LIST` on the resource. With
  them, and the resource in the API's discovery document,
  `kubectl get uipluginbundles` shows which digests a server publishes, which
  is the first thing to look at when a download returns 404. Antrea UI does not
  currently depend on them, and Kubernetes accepts an aggregated API without
  them, as long as its discovery document only lists what the server serves.
  The antrea-ui ServiceAccount needs no access to the objects: `kubectl get`
  runs with the operator's own RBAC.
- RBAC for the antrea-ui ServiceAccount, shipped with the plugin provider's chart.
  RBAC treats a subresource as a separate resource, so `get` on `download` has
  to be granted explicitly. The path has no namespace in it, so the resource is
  cluster-scoped and needs a `ClusterRoleBinding`. Do not use `resourceNames`:
  the digest is the resource name, and the grant has to cover every digest the
  server may publish, including future versions.

  ```yaml
  apiVersion: rbac.authorization.k8s.io/v1
  kind: ClusterRole
  metadata:
    name: plugin-bundle-reader
  rules:
  - apiGroups: ["ui.example.com"]
    resources: ["uipluginbundles/download"]
    verbs: ["get"]
  ---
  apiVersion: rbac.authorization.k8s.io/v1
  kind: ClusterRoleBinding
  metadata:
    name: plugin-bundle-reader
  roleRef:
    apiGroup: rbac.authorization.k8s.io
    kind: ClusterRole
    name: plugin-bundle-reader
  subjects:
  - kind: ServiceAccount
    name: antrea-ui
    namespace: <namespace antrea-ui is installed in>
  ```

- A consistent digest: `bundleSha256` is computed at build time and must match
  the bundle the endpoint serves. A release updates the ConfigMap and the
  served bundle together.

`manifest.json.asc` signs the exact bytes of `manifest.json`, so the provider's
chart must embed the signed file as is, without reformatting it.

## Validating a plugin's server

[`hack/validate-plugin-server.sh`](../hack/validate-plugin-server.sh) is a
sanity check of a plugin's server, with no need for Antrea UI to load the
plugin. It sends the requests the backend sends, for the
[frontend bundle](#downloading-the-bundle) and for the
[support bundle source](#support-bundle-sources), and checks the answers for
the common mistakes, against what this document and
[the source protocol](supportbundle.md#the-source-protocol) state. It is kept
simple on purpose: it does not repeat every rule of the backend, which has the
final word. It needs `curl` and `jq`, and `kubectl` for what goes through
kube-apiserver.

```bash
# The plugin is installed: its ConfigMap has the manifest, and the bundleURL if there is one.
hack/validate-plugin-server.sh --configmap antrea-ui-plugins/my-plugin --antrea-ui-namespace kube-system

# The server is deployed in the cluster, the ConfigMap is not: the manifest is a local file.
hack/validate-plugin-server.sh --manifest dist/manifest.json

# The server runs outside of Kubernetes.
hack/validate-plugin-server.sh --manifest dist/manifest.json --server https://localhost:8443 -- --cacert ca.crt

# No manifest: the endpoints are options.
hack/validate-plugin-server.sh --bundle-api-path /apis/ui.example.com/v1 --bundle-sha256 <digest> \
    --supportbundle-api-path /apis/foo.example.com/v1
```

What the manifest declares decides what is checked: a `bundleSource`, a
`supportBundle`, or both. An option naming an endpoint overrides the manifest.

- An `/apis/<group>/<version>` path is requested from kube-apiserver, with the
  current kubectl context, so the aggregated API server behind it has to be
  registered with an APIService. With `--server`, it is requested from that
  URL instead, which is how to check an aggregated API server on its own. The
  arguments after `--` are given to `curl`, for what such a server needs: a CA,
  a client certificate, the `X-Remote-*` headers of the aggregation layer.
- Requests to kube-apiserver are sent as the current kubectl user. With
  `--antrea-ui-namespace`, the requests the backend makes are sent as the
  ServiceAccounts it uses, `antrea-ui` for a frontend bundle and
  `antrea-ui-admin`, with its user extras, for a support bundle. This checks
  the RBAC the plugin ships too. It takes the right to impersonate, and
  Antrea UI installed in that namespace.
- A `bundleURL` is requested from where the script runs. For an `http` one
  that only resolves inside the cluster, forward a local port to its Service
  with `kubectl port-forward`, and give
  `--bundle-url http://localhost:<port>/<path>`. An `https` one that only
  resolves inside the cluster cannot be checked.
- A support bundle source is asked for a bundle, with no `since`, as the
  support bundle page asks for one (`--since` sets one). The bundle is then
  downloaded and deleted.

The script prints `FAIL` for what the backend rejects, and exits with an error
if there is any. It prints `WARN` for what may be a problem, such as a download
larger than the backend's default limit (`--max-bundle-bytes` and
`--max-source-bytes` take the limits of an installation), or a support bundle
the source does not delete. It does not check the manifest, nor its signature,
nor the content of the frontend bundle, which its SHA-256 ties to the manifest.

## Version compatibility

A plugin is built against a particular version of the host, so it declares which
ones it supports in `compatibleAntreaUI`. The range is matched against the full
version of the frontend that loads the plugin, not the backend's: the backend
serves one plugin index to every frontend, so only the frontend knows which
version it is. The backend therefore only checks that the range is present and
within a deliberately narrow grammar, and the frontend decides.

The grammar is a subset of what node-semver (which the frontend uses) accepts:
`||`-separated sets of space-separated comparators (`<`, `<=`, `>`, `>=`, `=`,
`^`, `~`, or none), each followed by a full `MAJOR.MINOR.PATCH[-prerelease]`
version. X-ranges (`1.x`), `*`, hyphen ranges (`1.0.0 - 2.0.0`), partial
versions (`1.0`), a `v` prefix, build metadata and other libraries' extensions
such as `,` or `!=` are rejected. A range the backend accepts therefore always
parses in the frontend.

Matching is plain `semver.satisfies()`, with no tolerance of its own — how much
drift a plugin accepts is up to how its author writes the range, and the one
exception is a frontend with no version to match (see below). Two things to know
about prerelease versions such as `1.0.0-rc.2`:

- SemVer treats `-rc.2` as a prerelease, which sorts *below* `1.0.0`, so a
  range like `>=1.0.0 <2.0.0` does **not** match it. A range only admits the
  prereleases of a `major.minor.patch` it mentions with a prerelease itself,
  e.g. `>=1.0.0-rc.1 <1.0.0-rc.3`.
- `1.0.0-rc.x` is not a wildcard. List the revisions you have tested, e.g.
  `1.0.0-rc.1 || 1.0.0-rc.2`, and add `|| 1.0.0` separately if the plugin
  also supports the final release.

The range is part of `manifest.json`, so a signature over the manifest covers it
too, and the backend checks the signature before looking at it.

The frontend learns its own version at build time, from the
`VITE_ANTREA_UI_VERSION` environment variable (`make build-frontend` sets it from
the `VERSION` file). A build where it is unset or not a valid semver version,
such as `yarn start` during development, has nothing to match against, so it
**skips the check and loads every plugin whatever its range says**, logging a
warning to the browser console. Blaming each plugin for a problem with the build
would be worse. Anything that builds the frontend image another way has to set
the variable, or no plugin will ever be reported as incompatible.

## Writing a plugin

A plugin is a standalone package — not part of the `client/web` Yarn
workspace, and it doesn't need `@antrea/ui-components`, apart from the
optional `/api` subpath described below. It relies on
`@antrea/ui-plugin-sdk` to register itself with the host, and on Antrea UI's
REST API. Its own `vite.config.ts` must bundle dependencies like
`lit` in, rather than externalizing them (unlike `@antrea/ui-components`) —
there's no host-provided import map for a runtime `import()`.

The host passes your element no credential, and there is none to ask for:
requests to the Antrea UI backend authenticate with the `antrea-ui-session`
cookie the browser already holds, so `credentials: 'include'` is the whole of
it. The [Pod Counter example](../plugins/examples/pod-counter/src/index.ts)
does exactly that with a plain `fetch`. If you would rather have
`apiFetch`/`apiFetchJSON` (they also turn a non-2xx response into an
`APIError`), note that `@antrea/ui-components` is not published to a
registry yet, so a plugin outside this repo has to depend on it the same way
it depends on the SDK: add
`"@antrea/ui-components": "file:<path-to-this-repo>/client/web/antrea-ui-components"`
to `package.json`, after building it (see below). Import from the
`@antrea/ui-components/api` subpath, not the package root: the root registers
every custom element, which throws in the host, where those tags are already
defined. A plugin bundles its own copy of that module, so its `apiFetch`
always makes same-origin requests and does not pick up the host's API base.
Never send an `Authorization` header of your own.

The complete [Pod Counter example](../plugins/examples/pod-counter/src/index.ts)
uses the host's Namespace picker and counts Pods in the selected Namespace or
across the cluster. It follows the URL, cancels obsolete requests, handles 401
and 403 responses, keeps the picker available after a refused request, and
explains a page with no scope. It also registers a
[Service Map node card](#service-map-node-cards). The picker judges the route's
`requires.resources`, so the example passes it no `resources`. Its route and
sidebar registration are:

```ts
import { registerRoute, registerSidebarEntry } from '@antrea/ui-plugin-sdk';

const PODS = [{ group: '', resource: 'pods', verb: 'list' }];
registerRoute({
    path: '/plugin/pod-counter', tag: 'antrea-plugin-pod-counter',
    requires: { namespaceScope: true, resources: PODS },
});
registerSidebarEntry({ label: 'Pod Counter', path: '/plugin/pod-counter' });
```

`registerRoute`'s `path` must not collide with a built-in route or another
plugin's; the host drops (and logs) whichever registration loses the race. `registerSidebarEntry` is independent of
`registerRoute`, so a plugin can add a sidebar entry without a route (e.g.
an external link) or vice versa; pass the same `path` to both to link them,
as above. `registerSidebarEntry`'s optional `icon` is SVG path `d` data,
16x16 (`viewBox="0 0 16 16"`), matching the built-in nav icons' style.

An entry can also nest under another top-level entry by setting `parentPath`
to that entry's `path` — a built-in page's (`overview`, `flows`, `summary`,
`traceflow`, `supportbundle`, `settings`) or another plugin's own top-level
entry's, with or without a leading slash. The host renders it as a collapsible
group (an `antrea-nav-group`, from `@antrea/ui-components` — the same primitive the
host would use to nest, say, Flow List and Service Map under Flow Visibility)
instead of a flat item. Nesting is one level deep: pointing `parentPath` at
an entry that is itself nested is invalid, and the host drops the nesting
(falling back to a top-level entry) and logs why.

`overview`, `summary`, `traceflow`, `flows` and `supportbundle` are themselves
gated by per-user RBAC (see [authentication.md](authentication.md)) and simply
don't render for a user who fails that gate; `flows` is shown to a user who holds
`watch` on `flows.observability.antrea.io` cluster-wide, may list namespaces, or
is named in any RoleBinding. `supportbundle` requires `list` on
`supportbundles.ui.antrea.io`. Nesting under any of them
still falls back to a top-level entry for such a user, same as the
invalid-nesting case above — but silently, per user, and without dropping
anything: the entry itself is always valid, it just isn't always nested.

`@antrea/ui-plugin-sdk` is a devDependency resolved from this repo's
workspace (`file:../../../client/web/antrea-ui-plugin-sdk` in
`package.json`) — build it once before building any example plugin. Its
types resolve from `@antrea/ui-components`' built `dist/`, so build that first:

```bash
cd client/web && yarn install
yarn workspace @antrea/ui-components build
yarn workspace @antrea/ui-plugin-sdk build
cd ../../plugins/examples/pod-counter
npm install && npm run build   # vite build (generates manifest.json), zips the rest into bundle.zip
```

The `build` script's `bundle.zip` step shells out to the `zip` binary, which
needs to be installed separately — it isn't an npm dependency. Without it,
`npm run build` fails with `zip: command not found`.

Your plugin can proxy any K8s API path, for reads (`GET`) as well as writes
(`POST`, `PUT`, `PATCH` and `DELETE`): there is no verb allowlist in front of
the proxy, and RBAC is the guard (see
[`pkg/server/api/k8s.go`](../pkg/server/api/k8s.go)). What decides whether the
call succeeds is the RBAC of whoever is logged in — which is why the example
handles a 403 rather than assuming the call goes through. Before the backend
called Kubernetes as the end user, every UI user had the same access and that
branch was dead code; now it is the ordinary outcome for a user whose role does
not cover the path and verb your plugin uses.

The one path the proxy refuses, with a 403, is the `proxy` subresource of
Services, Pods and Nodes (for example
`/api/v1/namespaces/<namespace>/services/<name>/proxy/`). It would serve a
workload's own responses on the UI's origin, where any script or cookie they
carry would act as the UI.

Read proxied responses with `fetch`. The proxy sends every response from the
API server with `Content-Security-Policy: sandbox` and drops any `Set-Cookie`,
so a response opened directly in the browser renders without scripts. Do not link to or embed
proxied responses.

RBAC for that path is **not** added to Antrea UI's own `clusterroles.yaml`.
Instead, ship your own `ClusterRole` labeled
`rbac.ui.antrea.io/aggregate-to-antrea-ui-admin: "true"`, which
[aggregates](https://kubernetes.io/docs/reference/access-authn-authz/rbac/#aggregated-clusterroles)
into the `antrea-ui-admin` ClusterRole automatically — see
[`plugins/examples/pod-counter/clusterrole.yaml`](../plugins/examples/pod-counter/clusterrole.yaml).
Creating (and RBAC-scoping) that ClusterRole is the responsibility of
whoever deploys the plugin, not Antrea UI itself. List only the verbs your
plugin uses: a write verb in that ClusterRole lets everyone who logs in with
the admin password make that write.

That aggregation only covers the admin-password mode, which impersonates the
`antrea-ui-admin` ServiceAccount, and support bundle collection, which always
runs as `antrea-ui-admin` (see
[supportbundle.md](supportbundle.md#trust-model)). Users who log in with their
own Kubernetes identity (OIDC, kubeconfig, token) are bound to a role the
cluster admin wrote, which your ClusterRole does not aggregate into — so your
plugin's pages will 403 for them until that admin grants the same permissions
deliberately. Say so in your plugin's install instructions. See
[authentication.md](authentication.md).

### Permission gating

A route, sidebar entry, Overview tab or Service Map node card provider can carry
`requires`, and the host hides it from users who don't meet it:

```js
const adminOnly = { clusterAdmin: true };
registerRoute({ path: '/plugin/admin', tag: 'my-admin-page', requires: adminOnly });
registerSidebarEntry({ label: 'Admin', path: '/plugin/admin', requires: adminOnly });

// Every query must pass can() against the user's rules.
registerLandingPageTab({
    id: 'policies', label: 'Policies', tag: 'my-policies-tab',
    requires: { resources: [{ group: 'crd.antrea.io', resource: 'clusternetworkpolicies', verb: 'list' }] },
});
```

A manifest-declared route (`federation.routes[].requires`) takes the same
shape.

`requires` has three fields, and `false` for either flag means "not written":

- `clusterAdmin: true` passes only for a user whose access summary reports
  `clusterAdmin`. It decides visibility alone: `namespaceScope` and `resources`
  beside it are ignored for visibility. On a route, `namespaceScope` still
  enables Namespace scope behavior for admins who see the page.
- `resources` lists permission queries. Without `namespaceScope`, a plain array
  or `{ allOf: [...] }` needs every query to pass `can()`, and
  `{ anyOf: [...] }` needs one. `can()` treats an unknown verdict (incomplete
  rules) as passing, the same as for the built-in pages. It must not be empty.
- `namespaceScope: true` declares a Namespace-aware page on a route. On a
  sidebar entry or a node card provider it only applies the availability rule
  below. On an Overview tab it also lets a Namespace picker use the tab's
  `resources` when the picker omits its own.

```js
// Cluster admins only.
{ clusterAdmin: true }

// Users who can list pods or services cluster-wide.
{ resources: { anyOf: [
    { group: '', resource: 'pods', verb: 'list' },
    { group: '', resource: 'services', verb: 'list' },
] } }

// A page that shows pods for one Namespace or all of them.
{ namespaceScope: true, resources: [{ group: '', resource: 'pods', verb: 'list' }] }
```

**Namespace-aware pages.** A page that shows content for one Namespace or all of
them follows the rules in
[namespace-scope-ux.md](design/namespace-scope-ux.md). `namespaceScope: true`
declares it. An Overview tab is the exception: the Overview is already a
Namespace-aware page, so on a tab `namespaceScope` only applies the availability
rule below and supplies the `resources` that a picker without its own uses.
If the tab omits scoped resources, the picker uses the scoped resources of
the route named by `path`, if any.
Unless `clusterAdmin: true` limits visibility to admins, the host applies the
same availability rule as for Inventory & Events and Flow Visibility, from
the cluster-scoped access summary alone (no per-Namespace check):

- The page is denied only when `resources` (a plain array or `anyOf`) is set and
  every query in it is denied, meaning no rule grants it. Otherwise it is not
  denied: some query is allowed, or the server could not list the user's rules
  completely, so absence of a rule proves nothing. With no `resources` it is
  never denied.
- The item shows unless the page is denied and the user also cannot reach a
  Namespace, meaning they may not list Namespaces and no RoleBinding names them.

This widens access, so be aware of what it shows: with no `resources`, every
signed-in user sees the item; with `resources`, so does anyone holding any
RoleBinding, whether or not it grants those permissions. The access summary's
Namespace list is a hint, and Kubernetes RBAC decides what the user gets, so the
page must handle a 403. List the permissions the page reads, never a write.
`allOf` is rejected beside `namespaceScope`, because the verdict is any-of.

A Namespace-aware page keeps its scope in the URL as `?namespace=<name>`, or
`?namespace=_all` for all Namespaces. No page uses `namespace` for anything
else, plugin pages included. The host carries the last scope the user chose in
the sidebar links of such a page. Whether a sidebar entry carries it depends on
the page, so it is the `namespaceScope` of the route at the entry's pathname that
counts; the entry's own `requires` only gates it. A custom-element route, and an
Overview tab, are handed the query string as a `locationSearch` property. A
federated Angular route reads `namespace` from the router itself.

**Using the Namespace picker.** The easiest way to do all of this is to render
`<antrea-namespace-scope>`, which wraps the same picker and scope controller as
Overview and Flow Visibility, with the same default order, URL handling and
last-scope bookkeeping. It renders into its own shadow root, so it needs none
of your styles, and handles communication with the host itself. Pass it the
`locationSearch` the host gave your element. If your route or Overview tab
declares `requires.namespaceScope: true`, the React host uses its
`requires.resources` when the picker omits `resources`. Pass an array or
`{ anyOf: [...] }` to override that declaration, for example when
switching between watching and listing. Listen for
`antrea-namespace-scope-state`, whose `detail` is the state (`scope`, `source`,
`access`, `error`, `note`, `offerAll`). It bubbles but is not composed, so it
stays inside your shadow root:

```ts
import { LitElement, html } from 'lit';
import { property, state } from 'lit/decorators.js';
import { registerRoute, namespaceScope, namespaceScopeSupported } from '@antrea/ui-plugin-sdk';
import type { NamespaceScopeState } from '@antrea/ui-plugin-sdk';

const PODS = [{ group: '', resource: 'pods', verb: 'list' }];

class PodsPage extends LitElement {
    @property({ attribute: false }) locationSearch?: string;
    @state() private scope: NamespaceScopeState | null = null;
    private requestScope?: string;

    render() {
        if (!namespaceScopeSupported()) return html`<p>This page needs a newer Antrea UI.</p>`;
        return html`
            <antrea-namespace-scope .locationSearch=${this.locationSearch}
                @antrea-namespace-scope-state=${(e: CustomEvent<NamespaceScopeState>) => {
                    this.scope = e.detail;
                    const key = namespaceScope().search(e.detail.scope);
                    if (key !== this.requestScope) {
                        this.requestScope = key;
                        // Cancel the previous request; load only when scope is non-null.
                        void this.load(e.detail.scope);
                    }
                }}></antrea-namespace-scope>`;
    }
}
customElements.define('pods-page', PodsPage);
registerRoute({ path: '/plugin/pods', tag: 'pods-page',
    requires: { namespaceScope: true, resources: PODS } });
```

`state.scope` is `{ kind: 'all' }`, `{ kind: 'namespace', namespace }` or `null`
(still loading, an invalid URL, or nothing to pick). Only `source: 'url'` and
`'picker'` are choices; a `'default'` is never reported or written. The state also
carries `error` for an invalid `?namespace=` or typed name, which the element
shows itself. Authorization is still the API's: the picker is a hint, so handle a
403.

When `state.access !== null`, `state.scope === null` and `!state.error`, the
page should explain why no data is shown, for example: "No Namespace could be
selected automatically. Use 'Namespace not listed' to enter a name." The element
already offers that way to type a Namespace; the page supplies the explanation.
Distinguish this state from loading and invalid input, which have their own feedback.

State events also report changes to access, validation errors and the scope
note: they are not a request to reload data. Compare the effective scope before
fetching, abort obsolete requests, and ignore late responses after the scope
changes or the page disconnects; the [Pod Counter example](../plugins/examples/pod-counter/src/index.ts)
shows the complete lifecycle, including reconnect and retry handling.

For a picker of your own, or a page that uses no Lit, `namespaceScope().create({
target, resources })` from the SDK gives the same logic without the element.
Its optional `resources` overrides the page's declaration just as the element's
property does; `setResources(undefined)` restores the page's declared permissions. Call
`setLocationSearch()` with each `locationSearch`, `subscribe()` for the state,
`select()` for a choice and `dispose()` when the page goes away. Call
`setResources()` when the permissions change, for example when switching
between watching and listing: a default is cleared until the new verdict is
ready, while an explicit URL or picker choice remains selected. When both the
query string and permissions change together, pass them in one call to
`setLocationSearch(search, { resources })` so subscribers see them together. Equivalent
resource arrays from a re-render do not reset the scope. Its
`state().access` holds what a picker offers (`candidates`, `cut`, `mayList`).
`namespaceScope().search(scope)` builds the query string that carries a scope to
another Namespace-aware page; it rejects invalid Namespace names instead of
interpreting them as All Namespaces. Do not bundle your own copy of the Namespace list
code: each plugin bundle has its own module state, which the host cannot reset when
the user signs out.

Both the element and the headless API use the host's adapter; neither requires
forwarding scope events. The route must declare `requires.namespaceScope: true`
for the React host to update `?namespace=` and remember the last scope chosen.
On a route without that declaration, a pick only changes the picker's local
state; the host still handles session expiry. An Overview tab's picker always
updates `?namespace=` and the last scope, declared or not: the scope belongs
to `/overview`, shared by its tabs. A host that loads federated routes
must publish an adapter before mounting plugins, and a federated page must pass
its router's query as `locationSearch`. The adapter's optional `getResources()`
returns the current page's declared permissions, read when access loads so
plugins created before the page is bound still use its declaration. Without
either explicit or host-provided resources, the verdict is allowed only for a
cluster admin and unknown for other users.

`namespaceScope()` and the element need a host that ships them. Raise
`compatibleAntreaUI` to that release and check `namespaceScopeSupported()`, as
above: on an older host the tag is an unknown element and renders nothing.

Without either the element or the headless API, a custom-element page does its
part with two events and one property, as the built-in pages do. For this
manual integration, the host records the last scope chosen only from
`antrea-namespace-scope-chosen`, so a page that merely reads `locationSearch`
leaves the Overview and Flow Visibility entries carrying a stale scope. The page
must:

- Follow `locationSearch` when it changes, for example when the user follows a
  sidebar link while the page is open.
- Report every valid scope, whether taken from its picker or from
  `locationSearch` (on mount and on each change), by dispatching
  `antrea-namespace-scope-chosen` with `detail: { scope }`, where `scope` is the
  name or `_all`. Never report a default, which is not a choice.
- Write only an explicit choice to `?namespace=`, in place with
  `history.replaceState`, then dispatch `antrea-namespace-scope-change` with
  `detail: { search }`, the new query string with its leading `?`, so the host
  router adopts the new location. Both events are `CustomEvent`s that bubble and
  are composed.

The host applies `requires` as follows:

- **Sidebar entries.** A user who doesn't meet a sidebar entry's
  requirement doesn't see the entry. A sidebar entry also inherits the
  `requires` of the route at its pathname, ignoring the link's query string and
  fragment, so gating the page hides its entries too. Different queries or
  fragments can still have separate entries. A hidden top-level entry hides
  the entries nested under it.
- **Routes.** A user who doesn't meet a route's requirement gets the host's
  "You do not have permission to view this page." panel instead of the page.
  The Angular host also skips loading the route's federation remote.
- **Overview tabs.** Overview appears if the user can see at least one tab.
  Access to Inventory & Events is independent of plugin tab permissions.
  A missing, unknown or inaccessible `?tab=` selects the first visible tab,
  starting with Inventory & Events and then plugins in registration order.
- **Node card providers.** A provider the user doesn't meet is left out, so
  cards show no rows from it. Every node's card still opens with the map's own
  rows. Set `namespaceScope: true` for a provider that loads rows per Namespace.
  This keeps the provider available to users who can reach a Namespace even
  when they lack the declared permissions cluster-wide. The provider must
  handle a 403 for the selected Namespace. Without the flag, the host checks
  the provider's `resources` cluster-wide.
- **Before the access summary loads**, gated items stay hidden. The sidebar
  also waits to show links to routes registered as Overview tabs until the
  host knows which tabs the user can see.
- **Malformed `requires`.** A malformed `requires` is logged, and the item
  is hidden.
- **Failed fetch.** If the summary fetch fails, gated items are shown, the
  same as the built-in pages.

This is a UI hint, not authorization: Kubernetes RBAC still authorizes every
API call your plugin makes, so keep handling a 403.

Any `requires` needs a host that supports permission gating. Older backends
silently drop `requires` from manifests, and older frontends ignore it and show
the item to everyone, including items with `clusterAdmin: true`. Set
`compatibleAntreaUI` to a range that starts at the release that adds permission
gating. Only frontend shells evaluate that range; the backend does not.

To hide parts of your own UI, use `access()` from `@antrea/ui-plugin-sdk`.
It wraps `window.__antreaPluginHost.access`, which the host keeps in sync
with the summary its own nav uses:

```js
import { access } from '@antrea/ui-plugin-sdk';

// access() returns the host's live view of the signed-in user's permissions. It takes no
// arguments: the host fills it in after login, so loaded() is false until then.
// Call this when the component mounts; call the returned function when it unmounts.
function bindTraceflowButton(button) {
  const a = access();
  const query = { group: 'crd.antrea.io', resource: 'traceflows', verb: 'create' };
  // Hide the button until permissions are loaded, then show it only if the user may create Traceflows.
  const update = () => { button.hidden = !a.loaded() || !a.can(query); };
  update();
  // subscribe() runs update again whenever the permissions load or change, and returns an unsubscribe function.
  return a.subscribe(update);
}
```

Never await `ready()` at the top level of a plugin entry module: the host
waits for entry imports before mounting the application that loads permissions.
Await it inside a component lifecycle callback, or use a subscription as above.

It also provides:

- `verdict()`, for the `allowed` / `unknown` / `denied` answer;
- `isClusterAdmin()`;
- `accessibleNamespaces()` (`null` means all Namespaces, or unknown);
- `meets(requirement)`, which applies the same check as `requires`;
- `forNamespace(namespace)`, for the user's rules within one Namespace.

`access()` throws on a host too old to provide it.

## Extending an existing page

Everything above adds a whole new page. A plugin can instead extend a page
Antrea UI already ships — e.g. render extra content in the service map's
edge details card, add a column to the flow list table, or add a tab to the
Overview landing page — via
`@antrea/ui-plugin-sdk`, modeled on
[Headlamp's plugin registry](https://headlamp.dev/docs/latest/development/plugins/functionality/)
(`registerDetailsViewSection`, `registerResourceTableColumnsProcessor`).

Call one of the SDK's `registerX()` functions as an import side effect in
your plugin's entry module — the same place a whole-page plugin calls
`customElements.define(...)`. A plugin can do both in the same module.

```ts
import { registerEdgeExtraRenderer, registerFlowTableColumnsProcessor, registerLandingPageTab, registerRoute } from '@antrea/ui-plugin-sdk';

// Renders into the service map's edge details card for the currently
// selected edge. Return null to render nothing for a given selection.
registerEdgeExtraRenderer((selection) => {
    const el = document.createElement('a');
    el.href = `/plugin/my-plugin?source=${selection.source}&target=${selection.target}`;
    el.textContent = 'Open in My Plugin';
    return el;
});

// Inserts, removes, updates, or reorders flow list table columns. Receives
// the current list — built-ins plus any earlier plugin's additions — and
// returns the new list.
registerFlowTableColumnsProcessor((columns) => [
    ...columns,
    { key: 'my-column', label: 'My Column', render: (entry) => entry.flow.k8s.flowType },
]);

// Adds a tab to the Overview landing page, next to the built-in "Inventory &
// Events" one. `tag`'s custom element is mounted the way the built-in tab is,
// with the same session-expiry wiring, when the tab is selected.
registerLandingPageTab({ id: 'my-plugin', label: 'My Plugin', tag: 'antrea-plugin-my-tab' });

// Or name a route registered with registerRoute() instead of the element, so a
// page that is already a route can also be a tab. The tab inherits the
// route's `requires` in addition to its own.
registerRoute({ path: '/plugin/policies', tag: 'my-policies-page' });
registerLandingPageTab({ id: 'policies', label: 'Policies', path: '/plugin/policies' });
```

Set exactly one of `tag` and `path` to a non-empty string. The host logs and
drops invalid tabs, including those whose `path` matches no registered route.
The tab's `path` must match the registered route path exactly, except that the
leading slash is optional. Do not append a query string or fragment.

When a user can see a tab registered by `path`, the host hides sidebar links
to that route, including links with a query string or fragment. Children of
a hidden plugin entry stay hidden. If the user cannot see the tab, the usual
sidebar access rules apply. Direct links still use the route's own access
requirements. Registering a tab by `tag` leaves sidebar links unchanged.

If you use `path`, set `compatibleAntreaUI` to a range that excludes releases
before support for path-based tabs. Older hosts expect a `tag` and cannot
render a tab registered by `path`.

`registerLandingPageTab`'s `id` must be neither `traffic-inventory` (the
built-in tab) nor an id another plugin already claimed; the host drops (and
logs) whichever registration loses the race, as it does for a colliding
route. A user who can see the tab can open `/overview?tab=<id>` even without
access to Inventory & Events. The route's `namespace` query
parameter is the page's Namespace scope (`?namespace=<name>`, or
`?namespace=_all`): it is kept when the user switches tabs, and a tab must not
use `namespace` for anything else.

Two things in what these functions receive can trip up a plugin written
against an earlier version:

- **A column's `render` may return a Lit `TemplateResult`, not only a string.**
  The built-in Source and Destination columns do, for an endpoint shown by
  name (its address goes on a second line) as well as for an endpoint whose
  identity the caller is not entitled to see. So on a cluster-wide stream, where
  nothing is withheld, they still return a template on every Pod row. A
  processor that calls `render(entry)` on a built-in column and treats the
  result as a string (concatenating it, taking its `length`, setting it as
  `textContent`) breaks for those columns. Wrap such a column instead of
  reading its output, or test for a string first. A column that returns a
  string is unaffected.
- **`EdgeSelection.source` and `target` are node ids, and not always a
  workload.** Where an endpoint is collapsed because its identity is withheld,
  the id is synthetic, such as `undisclosed-namespace:ns-c` or
  `undisclosed-peer:...`, and it names no workload. Do not build a URL or a
  Kubernetes lookup from it without checking it first; the `my-plugin?source=`
  link above is fine for a plugin that only passes the id back to its own page,
  and wrong for one that expects `namespace/name`. In the cluster-wide map,
  folded Namespaces use `namespace:<name>`. Optional `sourceKind` and
  `targetKind` distinguish `namespace`, `workload`, `external`,
  `undisclosedNamespace`, and `undisclosed`. Treat IDs as opaque and handle
  absent kinds when supporting older hosts. Only `namespace` can expand;
  undisclosed nodes remain withheld. Expanding or collapsing clears a selected
  edge (emitting `null`) if its ID disappears.

All registration functions, including the whole-new-page ones from "Writing
a plugin" above:

| Function | Extends | Notes |
| --- | --- | --- |
| `registerRoute` | Router | Adds a whole new page at `route.path`, rendering `route.tag`'s custom element. |
| `registerSidebarEntry` | Sidebar | Adds a nav entry linking to `entry.path`; nests under `entry.parentPath` if set. |
| `registerNodeCardProvider` | Service Map node card | Adds data or links below the map's own rows on the card that opens when the user right-clicks a node, or focuses it and presses Shift+F10 or the context menu key, or presses Enter or Space on a node inside an expanded Namespace. Multiple plugins can contribute to one card. |
| `registerEdgeExtraRenderer` | Service map edge details card | Called with an `EdgeSelection` on each selection change; return `null` to render nothing. |
| `registerFlowTableColumnsProcessor` | Flow list table | Plugin-added columns aren't sortable — only built-in columns carry the sort key. |
| `registerLandingPageTab` | Overview landing page | Adds a tab rendering the custom element named by `tab.tag`, or by the route at `tab.path`. `tab.id` must not be `traffic-inventory` or another plugin's id. |

These functions call into a small registry the host sets up on `window`
before loading any plugin — see
[`plugins.ts`](../client/web/antrea-ui/src/plugins.ts) for the host side and
[`antrea-flow-visibility-page.ts`](../client/web/antrea-ui-components/src/pages/antrea-flow-visibility-page.ts)
for how the registered functions are consumed. `@antrea/ui-plugin-sdk` only
re-exports types from `@antrea/ui-components` (a peer dependency,
types-only — nothing from it ends up in your plugin's bundle) so the shapes
stay in sync with what the host actually expects.

### Service Map node cards

Every Service Map node has a card. Right-click the node, or focus it and press
Shift+F10 or the context menu key, to open it. A left click, Enter, Space or
activation by assistive technology toggles the node's kept edge highlight
instead. A node inside an expanded Namespace keeps no highlight, so Enter,
Space or activation by assistive technology opens its card. A finger tap is a
click, and touch devices that send no context-menu event on long-press, such as
iOS and iPadOS Safari, cannot open a card. A divider follows the card's
heading, which names the node. A folded Namespace's card then shows its
internal traffic, a withheld Namespace's shows why its workloads are not shown,
and an External or Undisclosed node's shows what it stands for. A workload or
Service has no such row. Next comes a summary of all the node's traffic with
other nodes, including edges the busiest-edges limit does not draw. Rows from
node card providers follow below another divider.

Register the provider in the plugin's manifest `entry`. The
[pod-counter example](../plugins/examples/pod-counter/src/index.ts) adds a Pod
count to the cards of folded Namespaces and of workload or Service nodes with
a disclosed Namespace. The plugin uses the Kubernetes API to count Pods in
the selected Namespace. If the API returns a 403, the card displays the
permission error. After a successful count it also links to the cluster counter
when the user's access summary allows listing Pods cluster-wide or the verdict
is unknown. The link requires both the access API and Namespace scope support.
On hosts missing either, the card shows only the Namespace count.

Give each provider a plugin-qualified `id`. The host applies its optional
`requires` as described in [Permission gating](#permission-gating).
The host calls `getItems(node, signal, reportSessionExpired)` each time a card
opens, for every node. If the Antrea UI API returns a 401, call
`reportSessionExpired()` so the host sends the user back to sign in.
Return an array or a promise of an array containing any combination of these
rows:

```ts
type NodeCardItem =
    | { kind: 'value'; label: string; value: string }
    | { kind: 'link'; label: string; href: string };
```

Return an empty array to contribute nothing. Return it synchronously for a
node the provider does not cover: while any provider's promise is pending, the
card shows "Loading…" below the rows it has. A promise that rejects
contributes nothing. Pass the supplied `AbortSignal` to any fetch so closing
the card or switching nodes cancels the request. Links can be relative to the
document base or absolute HTTP(S) URLs.

The SDK exports `NodeSelection` as a discriminated union. A workload has its
display `label` and, when known, `namespace`. A destination-only Service has
a `name` and `namespace`. A folded `namespace` aggregate exposes its Namespace
name. A collapsed `undisclosedNamespace` has only the disclosed Namespace name.
For `external` and `undisclosed`, the kind is the only identity field.
Workload labels can group several Pods or fall back to an address.

When the card opens, the host supplies the node's `FlowEntry` groups in
`node.flowEntries`. Older hosts omit this field. Each group appears once,
including groups on edges hidden by the display limit.

| Array | Selected node | Policy fields for this node |
| --- | --- | --- |
| `incoming` | Destination | Ingress |
| `outgoing` | Source | Egress |
| `internal` | Both endpoints, for example within a folded Namespace | Both |

Treat the entries as read-only. The host shares them with the map. Reopen
the card to get an updated snapshot. Extract what you need and avoid keeping
`node.flowEntries` after `getItems` finishes. Holding on to the snapshot
keeps old flow records in memory as the store replaces them.

Each entry can represent multiple connections. `entry.flow.k8s` has the
displayed record's policy and rule fields, subject to the user's access.
`entry.verdicts` keeps distinct ingress and egress verdict pairs for the
entire connection key. A key can be reused, so earlier verdicts can belong
to different endpoints.

This provider uses the SDK's policy enums to count incoming groups whose
displayed record reports a drop by an Antrea NetworkPolicy.

```ts
import {
    NetworkPolicyRuleAction,
    NetworkPolicyType,
    registerNodeCardProvider,
} from '@antrea/ui-plugin-sdk';

registerNodeCardProvider({
    id: 'example.ingress-drops',
    getItems(node) {
        if (!node.flowEntries) return [];
        const drops = node.flowEntries.incoming.filter(({ flow }) =>
            flow.k8s.ingressNetworkPolicyType === NetworkPolicyType.ANP &&
            flow.k8s.ingressNetworkPolicyRuleAction === NetworkPolicyRuleAction.Drop
        );
        return [{
            kind: 'value',
            label: 'Incoming groups dropped by Antrea NetworkPolicy',
            value: String(drops.length),
        }];
    },
});
```

## Trying it locally

Antrea UI only makes sense running against a real cluster, so test against
one directly rather than a standalone dev server. Everything below is about
the plugin bundle itself, not the cluster — the fastest way to iterate is
`plugins.directory`, not a `ConfigMap`:

```bash
cd plugins/examples/pod-counter
npm install && npm run build   # vite build (generates manifest.json), zips the rest into bundle.zip
mkdir -p <plugins.directory>/pod-counter
cp dist/manifest.json dist/bundle.zip <plugins.directory>/pod-counter/
```

If the backend was installed with `plugins.signature.enabled=true`, sign the
build first and copy the signature across too (see "Signature verification"
above):

```bash
../../../hack/sign-plugin.sh dist/
cp dist/manifest.json dist/bundle.zip dist/manifest.json.asc \
  <plugins.directory>/pod-counter/
```

The backend's directory watch picks this up immediately, no restart needed
— refresh the browser and the plugin's page shows up. To iterate, just
rebuild and `cp` again; to remove it, delete
`<plugins.directory>/pod-counter`. RBAC still applies (see below), so
`kubectl apply -f clusterrole.yaml` once against whatever cluster the
backend is pointed at.

The rest of this section instead delivers the same plugin as a `ConfigMap`,
useful for testing that path specifically (e.g. before a real deployment, or
in the e2e test below). The commands below assume `@antrea/ui-plugin-sdk` is
already built (see "Writing a plugin" above), and that `<namespace>` is
`plugins.namespace` (see "How it works" above), which must be set for the
backend to watch for ConfigMap plugins at all.

```bash
cd plugins/examples/pod-counter
npm install && npm run build

kubectl create configmap pod-counter-plugin -n <namespace> \
  --from-file=dist/manifest.json --from-file=dist/bundle.zip
kubectl label configmap pod-counter-plugin -n <namespace> \
  ui.antrea.io/plugin=true
kubectl apply -f clusterrole.yaml
```

With `plugins.signature.enabled=true`, run `../../../hack/sign-plugin.sh
dist/` after the build and add a third file to the ConfigMap:

```bash
kubectl create configmap pod-counter-plugin -n <namespace> \
  --from-file=dist/manifest.json --from-file=dist/bundle.zip \
  --from-file=dist/manifest.json.asc
```

Use `kubectl create`/`delete` to update it, never `kubectl edit`: the
signature covers `manifest.json`'s exact bytes, and an edit can reflow them.

The last command grants the plugin's own RBAC (see above); without it, the
plugin's page loads but its K8s API call gets a 403. No Helm upgrade, no pod
restart otherwise: the backend's ConfigMap watch picks this up
immediately (note ConfigMaps are capped at 1MiB total, so this only works
for reasonably small plugins). Refresh the browser and the plugin's page
shows up. To iterate on the plugin's code:

```bash
npm run build
kubectl delete configmap pod-counter-plugin -n <namespace>
kubectl create configmap pod-counter-plugin -n <namespace> \
  --from-file=dist/manifest.json --from-file=dist/bundle.zip
kubectl label configmap pod-counter-plugin -n <namespace> \
  ui.antrea.io/plugin=true
```

To remove the plugin: `kubectl delete configmap pod-counter-plugin -n
<namespace>` — it disappears from `/api/v1/plugins/index.json` immediately.

This same flow — build the plugin, create the labeled ConfigMap, install
Antrea UI — is what
[`test/e2e/plugin_test.go`](../test/e2e/plugin_test.go) automates as a real
e2e test in [`kind_e2e.yml`](../.github/workflows/kind_e2e.yml), against an
actual Kind cluster rather than a standalone container.

## Future work

* **More extension points.** `@antrea/ui-plugin-sdk` (see "Extending an
  existing page" above) currently covers the Service Map's node and edge
  details cards, the flow list table, and the Overview landing page's tabs
  (`registerLandingPageTab`). Other built-in pages (Summary, Traceflow)
  don't expose any extension points yet — adding one means the
  same shape: a new registration function in the SDK, a registry entry in
  `plugins.ts`, and the target Lit component consuming the registered
  functions when it renders.
