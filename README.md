# @voxgig/sdkgen-infrapack

**Infrastructure targets** for the
[Voxgig SDK Generator](https://github.com/voxgig/sdkgen): your API's entities
in someone else's system, generated from the model your SDKs are generated
from.

An infrastructure provider is not an SDK. It is a plugin for someone else's
system — Seneca, Terraform — that exposes your API's entities in that system's
own vocabulary, layered on the SDK generated from the same model. A Postman
collection is the same idea for an API client. No target here is an SDK:
`seneca-provider` wraps one, and `postman` is derived from the model alone.

```bash
npm install --save-dev @voxgig/sdkgen-infrapack
voxgig-sdkgen package add @voxgig/sdkgen-infrapack
npm run generate
```

## Targets

| target | wraps | produces |
|---|---|---|
| `seneca-provider` | `ts` | a [Seneca](https://senecajs.org) plugin exposing entities as `provider/<name>/<entity>` |
| `postman` | nothing | [Postman](https://www.postman.com) collections: one folder per entity, and the model's flows as a runnable collection |

`terraform-provider` is designed and not yet built; see the design notes in the
sdkgen repository.

## `seneca-provider` needs the target it wraps

These are consumer targets: they switch every standard generation phase off and
emit their whole package from `Main`. `seneca-provider` fails without the `ts`
target it wraps, deliberately: add `ts` to your project before it. The one
exception is a provider that carries its own builder (below), which names the
SDK it wraps instead. `postman` wraps nothing and needs no other target.

There is no manifest field for that requirement. Nothing in
`sdkgen-package.json` says "this target needs that one", so this paragraph and
the error at generation are where the requirement lives.

## Client options go where the project's model puts them

A project's model can move an SDK client option to another path, or retire it,
with an option record under `main: kit: option`. Both targets read those
records, and say so with `provides: { option: 5 }`, the option table of sdkgen
5.

The credentials are options of their own, which the API's primary security
scheme binds: `apikey` for an API key, `token` for a bearer token, `username`
and `password` for HTTP Basic, and `key.id` and `key.secret` for a signing key.

- `seneca-provider` hands the keymap's `apikey` to the SDK at the path of the
  first credential the scheme binds, and the keymap's `secret` at the path of
  the second. Its documents and generated tests name the base URL, headers,
  path fragments and fetch override at theirs, and leave out an option the
  model retires. The keymap's own keys, `apikey`, `api` and `secret`, belong to
  the provider convention and do not move.
- `postman` names each variable that stands for a client option after the
  option's path: the server's URL after `base`, the credentials after the
  options the scheme binds, and the token exchange's after `client.id`,
  `client.secret` and `refresh`. A model that moves `token` to `login.token`
  gets an environment asking for `login.token`. A retired option's variable is
  named after the option, as a request still needs the value. A scheme that
  signs each request is left out of the collections, and their README says so.

Where no record moves an option, each variable is named after the option it
stands for: `base`, the credentials the scheme binds, and the token exchange's
`client.id`, `client.secret` and `refresh`.

Both targets need `@voxgig/sdkgen` 5.0.0 or later, the first release that
generates the option table they declare. An older generator does not compile
their model files, where `option` is a flag. The ts SDK's phrasing that
`postman` hands to sdkgen comes from the language module the target carries.

## Custom actions reach Seneca as `action$`

An API definition folds a non-CRUD verb into an ordinary operation as an
alternative route — GitHub's `PUT /repos/{owner}/{repo}/pulls/{n}/merge` is a
second point of the pull request's `update`. The SDK selects one with
`$action` in the call's argument. Seneca has no operation to add it to, so the
provider takes it as a directive, spelled the Seneca way:

```js
const pull = seneca.entity('provider/github/pull')

await pull
  .make$({ id: 42, owner: 'voxgig', repo: 'sdkgen',
           commit_title: 'Merge pull request #42' })
  .directive$({ action$: 'merge' })
  .save$()
```

`save$` routes by the operation the action belongs to, not by the command, so
an action folded into `create` is called as a create even on an entity that
carries an id. A name the entity does not have throws, naming the valid ones —
it never falls back to the plain command. Each generated provider lists its own
actions in its README and its reference.

`make$({ action$ })` does not work and cannot: `seneca-entity`'s `make$` copies
only keys without a `$`, plus the four directives it knows by name, so any
other trailing-`$` key is dropped before a store sees it. Use `directive$`, or
assign the property to an entity you have already made.

Providers generated before this gain their actions on the next regeneration.


## `seneca-provider` generates into its own repository

Unlike a language target, a Seneca provider is not a folder in the SDK
repository. It is an independently released npm package under the `@seneca`
scope, with its own license, workflow and release cadence, and it depends on
the SDK as an ordinary published dependency. Point it at that repository from
your project model:

```
main: kit: target: 'seneca-provider': output: path: '../../seneca/seneca-acme-provider'
```

The path resolves against the SDK repository root. Left unset, the provider
generates in-tree under `seneca-provider/`, which is a usable default for a
first look at the output.

Set that in `model/project.aontu`, not in the target's own file — `target add`
overwrites the latter.

So the SDK repository does not publish the provider. With sdkgen 4.44.1 or
later, its root README names the provider among its surfaces but leaves it out
of the Packages table, and the SDK repository gets no publish workflow for it.
The provider's own repository carries its README and its `publish.yml`. That
is why the target declares no `publish.registry.package`: declaring one brings
the Packages row back, and with it a second publish workflow in the SDK
repository, for a package the provider already publishes.

## Or the provider carries its own builder

The provider repository can instead hold a `.sdk/` of its own, which generates
the provider and nothing else, and leaves the SDK repository untouched. Its
`model/project.aontu` says so, and the standard `Root` that create-sdkgen
scaffolds reads it:

```
main: kit: phase: top: active: false
main: kit: phase: build: active: false
main: kit: doc: active: false
main: kit: target: 'seneca-provider': output: root: true
main: kit: target: 'seneca-provider': sdk: version: '0.0.1'
```

`output: root: true` generates the provider at the repository root, and is how
this target knows the builder is the provider's own. That builder has no `ts`
target, so it names the SDK itself: `sdk.version` is required, and
`sdk.package` overrides the derived package name. Both are refused in an SDK
project, where the `ts` target is the SDK.

The builder carries a copy of the SDK's API definition and guide. `make regen`
replaces them with those of the SDK fetched at the tag in `sdk-pin.json` before
generating. Generation then refuses to write when the builder's model and that
SDK's compiled model differ in what the SDK was generated from: an entity, an
operation's routes, parameters and actions, a field's type or requiredness, the
identity, the ancestors, the authentication or the servers. Titles and
descriptions are not compared. An ancestor is the entity a path parameter links
to, held in `relations.ancestors` as a string or as a record of kind `param`,
and the two forms compare alike; a link of any other kind is not compared. It
also refuses when the package name or version differ from the SDK's own
`ts/package.json`, which is read rather than the name re-derived, because the
SDK's generator may name packages by a rule this builder's does not share.
Generated without the SDK fetched, it warns that the check did not run.

A symlinked SDK checkout, from `make sdk-src SDK_SRC_FROM=<path>`, is read as
it is: `make sdk-src` never fetches or checks out a tag inside one.

To move to a newer SDK, set `sdk.version` and fetch its tag as you regenerate:

```bash
make regen SDK_TAG=v0.0.2
```

## An SDK that is not on npm yet

The generated `package.json` depends on the SDK by version range, which
installs only once the SDK is published. Until then, `sdk.dep` points it
elsewhere:

| `sdk.dep` | The dependency |
|---|---|
| `kind: 'release', ref: 'v1.0.0'` | the `npm pack` tarball attached to that GitHub release |
| `kind: 'git', ref: '<tag>'` | `github:<owner>/<repo>#<tag>`, installed from the root of that tag's tree |
| `spec: '<anything>'` | the value, verbatim |

npm cannot install a package from a subfolder of a git repository, and an
sdkgen SDK keeps its TypeScript package in `ts/`. A git dependency therefore
needs a tag whose tree is that folder, cut in the SDK repository:

```bash
git tag ts-v1.0.0 $(git commit-tree HEAD:ts -p HEAD -m "ts/ at v1.0.0")
git push origin ts-v1.0.0
```

and then `sdk: dep: { kind: 'git', ref: 'ts-v1.0.0' }`. The tag carries what
the folder holds, so an SDK that commits `ts/dist` needs nothing built on
install. The generated CI passes `--allow-git=all`, which npm 12 needs for a
git dependency, and so would anyone installing a published provider that
depends on one: publish the SDK to npm before the provider.

## `postman`: the API as Postman collections, by entity

Postman's own converter turns an OpenAPI definition into folders that mirror
its URL paths. This target organises the API the way the SDKs do: a folder per
entity, a request per operation and per custom action, each named as the SDK
names it. It writes Postman v12's native collection format (v3, YAML), in the
layout a Postman local workspace reads, into `postman/`:

```
postman/
  collections/<API title>/                one folder per entity
  collections/<API title> flows/          one folder per flow of the model
  environments/<name>.environment.yaml    the server, credentials and inputs
  README.md                               how to run them, and what is left out
```

**A record is addressed through its entity's variable.** Every request that
addresses a planet binds the definition's own placeholder (`:planet_id`) to
`{{planet_id}}`, whatever the route calls it, and a moon's routes bind their
planet the same way. A create remembers the record it makes, a list the first
record it finds while none is held, and a remove forgets the record it removed.

**The flows collection runs.** Each flow of the model is a folder of its
steps, and the model's own checks are its tests: a created record is listed, an
update reads back, a removed record is gone. A step whose inputs nothing gave is
skipped rather than sent with a variable unset, and fails the run unless
`strict` is `false`; `getonly=true` sends GET requests alone, as
`VOXGIG_GETONLY_GUARD` does for the SDK suites. With the
[Postman CLI](https://learning.postman.com/docs/postman-cli/postman-cli-overview/):

```bash
postman collection run "postman/collections/Solar System API flows" \
  --environment postman/environments/solar.environment.yaml \
  --env-var planet_id=earth
```

A flow that creates a record no request in the collections removes is still a
flow of the collection, and running it leaves that record behind.
`postman/README.md` lists such flows under a heading of their own, warns before
the command that runs every flow, and gives one that runs only the flows that
clean up after themselves, by naming their folders with `-i`.

**Credentials stay out of the files.** The environment carries an empty slot
for the one credential a run needs, and one for the password of HTTP Basic;
`postman/README.md` names them. Each is named after the client option the
API's scheme binds: `apikey` for an API key, `token` for a bearer token, and
`username` and `password` for HTTP Basic, unless the project's model moves
those options. Where the project's model switches the SDK's token
exchange on (`main: kit: feature: secrets: config: options: exchange: active:
true`), the collections make the exchange once a run, as the SDK does, and take
`access_token` as given when it is set: the client-credentials grant asks for
`client.id` and `client.secret`, and the refresh grant for `refresh`, named
after the client options the SDK's exchange reads and sent in the media type
and fields the token endpoint declares. Where the definition at hand does not
declare them, the collections make no exchange and ask for `access_token`.
With the exchange off, no exchange is written, even where the definition
describes a token endpoint.

**Upgrading from sdkgen 4: a saved environment asks for the old names.** The
target now names every variable after the client option the SDK reads, so an
environment saved from collections it generated with sdkgen 4 needs these
variables renamed. A newly generated environment has the new names already.

| Credential | With sdkgen 4 | With sdkgen 5 |
|---|---|---|
| Bearer token | `apikey` | `token` |
| HTTP Basic | `apikey` and `secret` | `username` and `password` |
| Token exchange, refresh grant | `refresh_token` | `refresh` |
| Token exchange, client-credentials grant | `client_id` and `client_secret` | `client.id` and `client.secret` |

An API key keeps `apikey`, and `access_token`, which is not a client option,
keeps its name. Where the project's model moves one of these options, the
variable is named at the option's path instead. An API whose primary scheme
signs each request gets no credential variable at all: the collections leave
the signature for you to add, and their README says so.

**Requests come from the model**, so they send what the SDK sends: the same
routes, parameters under the definition's names, and the credential where the
SDK puts it. Where the build publishes the resolved API definition, as a
project's own build does, request bodies are sampled from the definition's
schemas, enums and examples included; otherwise they are placeholders by field
type. What a collection cannot hold — a GraphQL route, a body that is not
JSON, a response it cannot read a record from — is left out, logged at
generation, and listed in `postman/README.md`.

Generated in tree, the target makes the SDK repository a Postman local
workspace: open it in Postman, or run the Postman CLI from its root. To
generate into another workspace instead, point `output: path` at that
workspace's `postman/` folder.

## Parity

Every target here declares `CONSUMER`. That is not a coverage tier alongside
`FULL`, `MIRRORED` and `UNCOVERED`, which grade a language target against the
shared corpus. A consumer target has no utility layer to measure, so it is
outside that system — and says so, rather than omitting the field, which cannot
be told apart from an author who did not know it existed.

## Developing

```bash
npm install
npm test          # the comment gate, the dependency gate, then the suite
```

A committed dependency must name a published npm package or a GitHub
reference; local wiring to a sibling checkout is how a change gets tested
before its dependency is released, and undoing it is part of finishing.
`make deps` checks that and `make deps-test` runs its own suite; `npm test`,
the pre-push hook and CI all run the gate, so it cannot be forgotten.

The suite runs on `@voxgig/sdkgen/testkit`: it installs this package into a
staged consumer through the real `package add`, compiles the components the way
a consumer's build does, and generates.

Every target is also generated from real API definitions: solar, elementdemo
and taxonomy, the synthetic APIs of
[voxgig/apidef-validate](https://github.com/voxgig/apidef-validate), vendored in
`test/def/`. Each is built into a model by apidef, as a project's own build
does, so a target is tested on what it is actually given. The copies are not
edited here: change the upstream definition, then refresh them with

```bash
npm run vendor-defs                  # the newest version of each, from main
npm run vendor-defs -- --ref <sha>   # or from a branch, tag or commit
```

which records the commit and every file's sha256 in `test/def/vendor.json`;
`npm test` fails on a copy that no longer matches. The script needs git and
fetches only the files it vendors.

The `postman` suite hands its output to the
[Postman CLI](https://www.npmjs.com/package/postman-cli), a devDependency
tracking the latest release: its linter, and its runner against a stand-in
server built from each definition alone (`test/mock.js`), which refuses any
request the definition does not describe. The CLI installs a native binary of
some hundreds of megabytes for the platform; where it is missing those tests
skip and say so.

Two tests **skip** against a published sdkgen whose test kit predates the
`outside` option, which is what lets a suite express out-of-tree generation at
all. They report the skip rather than passing quietly, and start running as
soon as that release lands.

Validate the package itself with:

```bash
npx voxgig-sdkgen package check .
```

## Releasing — OIDC dispatch, never a local publish

**NOTHING IS PUBLISHED FROM A WORKSTATION.** The release is performed by
GitHub Actions over OIDC trusted publishing, and the way you start it is a
workflow dispatch:

```bash
gh workflow run publish.yml --ref main -f expect_sha=$(git rev-parse HEAD)
```

Bump the version in **both** `package.json` and `sdkgen-package.json` first,
on `main`, in a reviewable commit — nothing in the workflow commits. The
workflow verifies, publishes to npm, then tags `v<version>`.

Never `npm publish` from a checkout: it goes out over a stored token with no
provenance. The one exception is a package's very first version, which npm
gives no way to automate — see [`release/README.md`](release/README.md), which
carries the full record, the `npm trust` registration, and what the 404 at the
end of a green run actually means.

Never hand a release back as "run this locally yourself". A release is a
dispatch: prepare the commit, then dispatch the workflow.

## Provenance

`seneca-provider` was generated from the same trees that shipped inside
`@voxgig/sdkgen`. Before it moved, its output was compared file by file against
the bundled version from the same model: **21 files, 0 differences**, identical
warnings and an identical placeholder scan. Nothing about a generated provider
changed in the move.
