import { Link } from 'react-router'

import DocsLayout, { CodeBlock } from '~/components/DocsLayout'

const declareReq = `curl -X POST https://www.underlay.org/api/uses \\
  -H "Authorization: Bearer $UNDERLAY_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "name": "Shoreline Atlas",
    "description": "Every survey site on one map.",
    "link": "https://atlas.example.org",
    "collections": [
      {"collection": "coastal-survey/sightings", "major": true, "minor": true},
      "coastal-survey/stations"
    ],
    "webhookUrl": "https://atlas.example.org/hooks/underlay"
  }'`

const declareRes = `{
  "id": "4c94…",
  "name": "Shoreline Atlas",
  "public": true,
  "org": null,
  "collections": [
    {"owner": "coastal-survey", "slug": "sightings", "public": true,
     "major": true, "minor": true, "patch": false},
    {"owner": "coastal-survey", "slug": "stations", "public": true,
     "major": false, "minor": false, "patch": false}
  ],
  "canManage": true,
  "webhook": {"url": "https://atlas.example.org/hooks/underlay", "enabled": true, …},
  "webhookSecret": "ulwhsec_3f9a…",
  …
}`

const deliveryBody = `POST /hooks/underlay HTTP/1.1
Content-Type: application/json
X-Underlay-Event: version.created
X-Underlay-Delivery: 0b6f…
X-Underlay-Signature: sha256=5d41402abc4b2a76…

{
  "event": "version.created",
  "use": {"id": "4c94…", "name": "Shoreline Atlas"},
  "collection": {"owner": "coastal-survey", "slug": "sightings"},
  "version": {"semver": "v2.4.0", "hash": "ul:ver:e5f6…", "major": 2, "minor": 4,
              "patch": 0, "recordCount": 18240, "assetCount": 0},
  "bumpType": "minor",
  "delivery": {"id": "0b6f…", "timestamp": "2026-12-10T15:04:05.000Z"}
}`

const skipOwn = `// Remember the versions your own tool pushed (the commit's response has their hash)…
const pushed = new Set<string>()
const result = await commit(session) // → {"semver", "hash", …}
pushed.add(result.hash)

// …and skip their deliveries.
if (body.event === 'version.created' && pushed.has(body.version.hash)) return ok()`

export default function DocsUses() {
  return (
    <DocsLayout title="Declaring uses">
      <p>
        A <strong>use</strong> is something built using Underlay collections: a site, an internal
        tool, a book or paper, or a script that maintains a collection. Declaring one lists it under
        each collection&rsquo;s <strong>Used by</strong> tab and on the page of the organization
        that holds them, and can send it a webhook when those collections publish new versions.
        Listing a collection gives no access to it: reading and pushing still take the usual
        permissions.
      </p>

      <h2 id="what-a-use-holds">What a use holds</h2>
      <ul>
        <li>
          <strong>Name</strong> (up to 100 characters) and <strong>description</strong> (up to 500).
        </li>
        <li>
          <strong>Link</strong>, optional: an <code>http</code> or <code>https</code> address. A
          book, a script, or an internal tool may have none.
        </li>
        <li>
          <strong>Image</strong>: the link&rsquo;s social image (<code>og:image</code>, else{' '}
          <code>twitter:image</code>), copied to Underlay after you declare it, or one you upload
          (JPEG, PNG, GIF, or WebP, up to 2 MiB), which wins. With neither, a tile with the
          name&rsquo;s first letter.
        </li>
        <li>
          <strong>Public or private</strong>. A private use shows only to whoever it&rsquo;s listed
          by: you, or the organization&rsquo;s members.
        </li>
        <li>
          <strong>Listed by</strong>: you, or an organization you own or administer (below).
          Underlay can&rsquo;t check who made what a use links to, so a use says who listed it.
        </li>
        <li>
          <strong>Collections it uses</strong>: 1 to 50, each one it can read (below), public or
          private. One list, whether the use reads a collection, pushes to it, or both.
        </li>
        <li>
          <strong>Webhook</strong>, optional: one URL for all its collections, and per collection,
          which kinds of version to send (below).
        </li>
      </ul>

      <h2 id="who-owns-it">Who it&rsquo;s listed by</h2>
      <p>
        A use is listed by you or by an organization, and acts with that access: it lists only
        collections they can read, and gets their webhooks only while they can read them.
      </p>
      <ul>
        <li>
          <strong>Your own use</strong> lists public collections and the private ones you can read.
          When you lose access to one, it drops off that collection&rsquo;s Used by and its webhooks
          stop. Only you see it when it&rsquo;s private, and only you edit it.
        </li>
        <li>
          <strong>An organization&rsquo;s use</strong> acts as the organization: it lists public
          collections and the organization&rsquo;s own, private ones included, but never another
          organization&rsquo;s private collection, even one you can read. Its owners and admins edit
          it, webhook included, and its members see it when it&rsquo;s private. It stays the
          organization&rsquo;s when the person who declared it leaves.
        </li>
      </ul>
      <p>
        A public use is listed under Used by for anyone who can see the collection. A private
        collection it lists shows by name only to people who can read it; everyone else sees
        &ldquo;a private collection&rdquo;.
      </p>
      <p>
        <strong>Handing it on.</strong> Changing Listed by moves a use: from you to an organization
        you administer, between two organizations you administer, or back to you if you declared it.
        Whoever it moves to must be able to read every collection it lists, or the change is refused
        with the ones in the way named. Its webhook keeps its URL, gets a new secret (shown once),
        and starts a new delivery log.
      </p>

      <h2 id="declare-one">Declare one</h2>
      <p>
        On underlay.org, choose <strong>Declare new use</strong> from the <strong>+</strong> menu,{' '}
        <strong>Use this data</strong> in the sidebar of a collection or organization page, or{' '}
        <strong>Use this collection</strong> on a collection&rsquo;s Used by tab. From code,{' '}
        <code>POST /api/uses</code>:
      </p>
      <CodeBlock>{declareReq}</CodeBlock>
      <p>
        The response is the use as you see it. <code>webhookSecret</code> appears this once, when a
        webhook is first set; store it. Edit the use with <code>PATCH /api/uses/:id</code>, the same
        fields, each optional. The{' '}
        <Link to="/docs/api/uses" className="text-link underline">
          Uses API
        </Link>{' '}
        lists every route.
      </p>
      <CodeBlock>{declareRes}</CodeBlock>

      <h2 id="which-keys-can-declare">Which keys can declare</h2>
      <p>
        A use is made by a person, so declaring and editing take a signed-in session or a personal
        API key made in your own settings. A key made on an organization&rsquo;s keys page, an
        organization&rsquo;s own key, and a key confined to some collections get <code>403</code>.
      </p>
      <ul>
        <li>
          A <code>write</code> key declares and edits uses for you alone.
        </li>
        <li>
          Declaring one for an organization (<code>&quot;org&quot;: &quot;slug&quot;</code>) takes
          an <code>admin</code> key, or a session, of one of its owners or admins.
        </li>
        <li>
          A <code>read</code> key can list your uses (<code>GET /api/uses</code>) and read any you
          can see.
        </li>
      </ul>

      <h2 id="webhooks">Webhooks</h2>
      <p>
        Each collection a use lists has three flags, <code>major</code>, <code>minor</code>, and{' '}
        <code>patch</code>, all <code>false</code> by default: nothing is sent until you set one.
        Underlay&rsquo;s version numbers say what changed: major for schemas, minor for records,
        patch for metadata. When a collection publishes a version of a kind its flag asks for, the
        use&rsquo;s URL gets a signed <code>POST</code>:
      </p>
      <CodeBlock>{deliveryBody}</CodeBlock>
      <p>
        The body is a collection webhook&rsquo;s plus <code>use</code>. The counts are those the
        use&rsquo;s owner sees: a version&rsquo;s whole counts for a member of the
        collection&rsquo;s organization, its public counts for anyone else. Check{' '}
        <code>X-Underlay-Signature</code>: <code>sha256=</code> and the hex HMAC-SHA256 of the raw
        body with your secret. A test ping (<code>POST /api/uses/:id/webhook/test</code>, up to 10 a
        minute) has event <code>ping</code> and <code>collection: null</code>. Failures are retried
        as for collection webhooks (up to 5 attempts, a minute apart and doubling, at most 6 hours),
        and deliveries are kept for 30 days. Delivery is at least once: use <code>delivery.id</code>{' '}
        to drop a repeat.
      </p>
      <p>
        <strong>Your own pushes.</strong> A delivery goes out for every version of a kind you asked
        for, including the versions your own tool pushed. Underlay doesn&rsquo;t know which use made
        a version, so skipping your own is your tool&rsquo;s job:
      </p>
      <CodeBlock>{skipOwn}</CodeBlock>
      <p>
        An organization&rsquo;s use&rsquo;s webhook is the organization&rsquo;s: any of its owners
        and admins can change the URL, rotate the secret, or turn it off. When someone who set one
        up leaves, check where it sends.
      </p>

      <h2 id="for-organizations">For organizations</h2>
      <ul>
        <li>
          <strong>Our uses</strong> (organization settings) lists the organization&rsquo;s own uses.
          Its owners and admins can edit each one.
        </li>
        <li>
          <strong>Pins.</strong> Settings &rsaquo; Page pins up to 8 uses under Used by in the
          page&rsquo;s sidebar, other people&rsquo;s included.
        </li>
        <li>
          <strong>Hiding.</strong> Owners and admins can hide someone else&rsquo;s use, built using
          the organization&rsquo;s collections, from its page and its collections&rsquo; Used by
          tabs. Members still see it, marked Hidden. Hiding changes only what the page shows: the
          use&rsquo;s webhooks and its own page are unchanged. To keep one of your own out of sight,
          make it private.
        </li>
      </ul>

      <h2 id="limits">Limits</h2>
      <ul>
        <li>200 uses per person.</li>
        <li>50 collections per use.</li>
        <li>8 pinned uses per organization.</li>
      </ul>
    </DocsLayout>
  )
}
