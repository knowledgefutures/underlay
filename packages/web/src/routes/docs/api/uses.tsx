import { Link } from 'react-router'

import DocsLayout, { CodeBlock } from '~/components/DocsLayout'

/** One endpoint within a section: its method and path, who may call it, and what it does. */
function Endpoint({
  route,
  scope,
  children,
}: {
  route: string
  scope: string
  children?: React.ReactNode
}) {
  return (
    <div className="endpoint">
      <h3 className="!text-ink !mt-5 font-mono !text-[0.85rem] !tracking-normal !normal-case">
        {route}
      </h3>
      <p className="scope">{scope}</p>
      {children}
    </div>
  )
}

const body = `{
  "name": "Shoreline Atlas",            // required, up to 100 characters
  "description": "…",                   // up to 500
  "link": "https://atlas.example.org",  // http or https, up to 500
  "public": true,                       // default true
  "org": "coastal-survey",              // an org you own or administer; null or absent: just you
  "collections": [                      // 1 to 50, each one you can read
    {"collection": "coastal-survey/sightings", "major": true, "minor": false, "patch": false},
    "coastal-survey/stations"           // a bare "owner/slug": every flag false
  ],
  "webhookUrl": "https://…",            // https, not a local or private address; null: none
  "webhookEnabled": true                // default true
}`

const view = `{
  "id": "4c94…",
  "name": "Shoreline Atlas",
  "description": "…",
  "link": "https://atlas.example.org",
  "imageUrl": "https://…/avatars/use-4c94…/link-9f2e….png",
  "imageSource": "link",                // "upload", "link", or null
  "public": true,
  "declaredIn": "form",
  "org": {"slug": "coastal-survey", "name": "Coastal Survey", "avatarUrl": null, "coverColor": null},
  "madeBy": {"name": "Ana Ruiz"},
  "collections": [
    {"owner": "coastal-survey", "slug": "sightings", "name": "Sightings", "public": true,
     "major": true, "minor": false, "patch": false},
    {"owner": null, "slug": null, "name": null, "public": false}   // one you can't read
  ],
  "createdAt": "…",
  "updatedAt": "…",
  "canManage": true,
  // For those who can manage it:
  "isManager": true,
  "needsClaim": false,
  "managedBy": null,                    // {"name"} once someone else took it over
  "takenOverAt": null,
  "hiddenBy": [{"slug": "other-lab", "name": "Other Lab"}],
  "webhook": {"url": "https://…", "enabled": true, "lastDeliveryAt": "…", "lastStatus": "success"}
}`

const deliveries = `{
  "deliveries": [
    {"id": "0b6f…", "event": "version.created", "collection": "coastal-survey/sightings",
     "private": false, "semver": "v2.4.0", "bumpType": "minor", "status": "success",
     "attempts": 1, "responseCode": 200, "error": null, "durationMs": 184,
     "createdAt": "…", "deliveredAt": "…"},
    {"id": "7a1c…", "event": "version.created", "collection": null, "private": true,
     "semver": null, "bumpType": "major", "status": "success", …}
  ]
}`

export default function DocsApiUses() {
  return (
    <DocsLayout title="Uses API">
      <p>
        Uses are what people built using collections, listed under each collection&rsquo;s Used by
        tab.{' '}
        <Link to="/docs/uses" className="text-link underline">
          Declaring uses
        </Link>{' '}
        explains them; this page lists the routes. Paths that start <code>…/:owner/:slug</code> are
        under <code>/api/collections</code>.
      </p>
      <p>
        Declaring and changing a use take a signed-in session or a personal API key (made in your
        own settings, not confined to some collections); other keys get <code>403</code>, and{' '}
        <code>read</code> keys can only read. Managing a use (<code>canManage</code>) is for its
        manager and, for a use made for an organization, that organization&rsquo;s owners and
        admins. A use the caller can&rsquo;t see answers <code>404</code>.
      </p>

      <h2 id="the-use">The use</h2>
      <p>Every route that returns a use returns it as the caller sees it:</p>
      <CodeBlock>{view}</CodeBlock>

      <h2 id="declare-and-edit">Declare and edit</h2>
      <Endpoint route="GET /api/uses" scope="Auth: session or personal key (read)">
        <p>
          My uses: those the caller made or manages, newest first, as{' '}
          <code>{'{"uses": [use]}'}</code>.
        </p>
      </Endpoint>

      <Endpoint route="POST /api/uses" scope="Auth: session or personal key (write)">
        <p>The body:</p>
        <CodeBlock>{body}</CodeBlock>
        <p>
          <code>201</code> with the use, and <code>webhookSecret</code> when a webhook was set: the
          only time it is shown. A collection that doesn&rsquo;t exist and one you can&rsquo;t read
          get the same <code>422</code>. A person may declare up to 200 uses.
        </p>
      </Endpoint>

      <Endpoint route="GET /api/uses/:id" scope="Auth: any; private uses need access">
        <p>
          The use, with <code>starred</code> for a signed-in caller, and <code>hideableFrom</code> (
          <code>[{'{slug, name, hidden}'}]</code>) for an owner or admin of an organization whose
          page it shows on.
        </p>
      </Endpoint>

      <Endpoint route="PATCH /api/uses/:id" scope="Auth: those who manage it">
        <p>
          The fields of a declaration, each optional. <code>collections</code> replaces the list;
          collections the caller can&rsquo;t read stay as they were. Changing <code>org</code> is
          for the use&rsquo;s manager only, and <code>null</code> (just you) for its maker. Setting
          a new <code>webhookUrl</code> is for its manager only; others may set it to{' '}
          <code>null</code> or change <code>webhookEnabled</code>. A first URL returns{' '}
          <code>webhookSecret</code>, once.
        </p>
      </Endpoint>

      <Endpoint route="DELETE /api/uses/:id" scope="Auth: those who manage it">
        <p>Deletes it, its images, its delivery log, and everyone&rsquo;s stars on it.</p>
      </Endpoint>

      <Endpoint route="POST /api/uses/:id/image" scope="Auth: those who manage it">
        <p>
          <code>multipart/form-data</code> with one JPEG, PNG, GIF, or WebP file, up to 2 MiB. It
          replaces the link&rsquo;s social image. Returns <code>{'{"ok": true, "imageUrl"}'}</code>.
        </p>
      </Endpoint>

      <Endpoint route="DELETE /api/uses/:id/image" scope="Auth: those who manage it">
        <p>Removes the image; the link&rsquo;s social image is looked for again.</p>
      </Endpoint>

      <Endpoint route="POST /api/uses/:id/claim" scope="Auth: org owner or admin">
        <p>
          Take over a use made for the organization whose manager is no longer a member (
          <code>needsClaim</code>). <code>409</code> if its manager is still a member, or someone
          took it over first.
        </p>
      </Endpoint>

      <h2 id="webhook">Webhook</h2>
      <p>
        The payload, signature, and retries are in{' '}
        <Link to="/docs/uses#webhooks" className="text-link underline">
          Declaring uses
        </Link>
        .
      </p>
      <Endpoint route="POST /api/uses/:id/webhook/secret" scope="Auth: its manager">
        <p>
          A new secret, returned once as <code>{'{"ok": true, "webhookSecret"}'}</code>. The old one
          stops signing at once.
        </p>
      </Endpoint>
      <Endpoint route="POST /api/uses/:id/webhook/test" scope="Auth: those who manage it">
        <p>
          Queue a signed <code>ping</code>, logged with the deliveries. Returns{' '}
          <code>{'{"ok": true, "deliveryId"}'}</code>.
        </p>
      </Endpoint>
      <Endpoint route="GET /api/uses/:id/deliveries?limit=" scope="Auth: those who manage it">
        <p>
          Recent deliveries, newest first (<code>limit</code> default 50, max 200). A collection the
          caller can&rsquo;t read has <code>collection</code> and <code>semver</code>{' '}
          <code>null</code> and <code>private: true</code>.
        </p>
        <CodeBlock>{deliveries}</CodeBlock>
      </Endpoint>
      <Endpoint
        route="POST /api/uses/:id/deliveries/:deliveryId/retry"
        scope="Auth: those who manage it"
      >
        <p>
          Send a delivery again, with its attempts reset. It isn&rsquo;t sent if the manager can no
          longer read its collection.
        </p>
      </Endpoint>

      <h2 id="used-by">Used by</h2>
      <Endpoint route="GET …/:owner/:slug/used-by" scope="Auth: any who can read the collection">
        <p>
          <code>{'{"uses": [use]}'}</code>, newest first. Members of the owning organization also
          get uses it hid, marked <code>&quot;hidden&quot;: true</code>.
        </p>
      </Endpoint>
      <Endpoint route="GET /api/accounts/:slug/used-by?only=" scope="Auth: any">
        <p>
          Everything built using the organization&rsquo;s collections:{' '}
          <code>{'{"count", "uses": [use], "pinned": [id]}'}</code>. With <code>only=pinned</code>,{' '}
          <code>uses</code> holds just the pinned ones, in order.
        </p>
      </Endpoint>
      <Endpoint route="GET /api/accounts/:slug/uses" scope="Auth: org members">
        <p>
          Our uses: those made for the organization, as <code>{'{"uses": [use]}'}</code>.
        </p>
      </Endpoint>
      <Endpoint route="PUT /api/accounts/:slug/pinned-uses" scope="Auth: org owner or admin">
        <p>
          <code>{'{"pinned": [id]}'}</code>: up to 8 uses its Used by lists, in order, none of them
          hidden.
        </p>
      </Endpoint>
      <Endpoint route="PUT /api/accounts/:slug/hidden-uses/:id" scope="Auth: org owner or admin">
        <p>
          Hide someone else&rsquo;s use, built using the organization&rsquo;s collections, from its
          page and its collections&rsquo; Used by (<code>DELETE</code> shows it again). The
          organization&rsquo;s own uses can&rsquo;t be hidden. Display only: webhooks continue.
        </p>
      </Endpoint>

      <h2 id="stars">Stars</h2>
      <p>
        A signed-in person&rsquo;s own list of collections and uses. Nobody else sees it, and there
        are no counts.
      </p>
      <Endpoint route="GET /api/stars" scope="Auth: session or personal key">
        <p>
          <code>{'{"collections": [...], "uses": [use]}'}</code>, newest star first, leaving out
          what the caller can no longer see.
        </p>
      </Endpoint>
      <Endpoint route="PUT, DELETE …/:owner/:slug/star" scope="Auth: session or personal key">
        <p>Star or unstar a collection the caller can read.</p>
      </Endpoint>
      <Endpoint route="PUT, DELETE /api/uses/:id/star" scope="Auth: session or personal key">
        <p>Star or unstar a use the caller can see.</p>
      </Endpoint>
    </DocsLayout>
  )
}
