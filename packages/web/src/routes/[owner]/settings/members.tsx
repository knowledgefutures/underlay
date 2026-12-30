import { type FormEvent, useEffect, useState } from 'react'
import { Link, useParams, useRevalidator } from 'react-router'

import SettingsLayout, { orgSettingsRail } from '~/components/SettingsLayout'
import { Alert, Badge, Button, Input } from '~/components/ui'
import { useAppContext } from '~/lib/app-context'
import { formatDate } from '~/lib/format'
import { canManage, useOrgRole } from '~/lib/org-role'

/** A member as the roster lists them (server api/org-members.ts). */
interface RosterMember {
  id: string
  userId: string
  role: string
  name: string | null
  email: string
  public: boolean
}

interface Invitation {
  id: string
  email: string
  role: string | null
  expiresAt: string
}

/** The response's error, or `fallback`. */
async function errorOf(res: Response, fallback: string): Promise<string> {
  const body = await res.json().catch(() => ({}))
  return body.error ?? fallback
}

export default function OwnerSettingsMembers() {
  const { owner } = useParams()
  const { currentUser } = useAppContext()
  const revalidator = useRevalidator()

  // What to show; the roster says what the server decided (`viewer`), and the server
  // checks every change. A KF admin manages it as an owner without being a member.
  const { member, manage } = useOrgRole(owner)
  const [viewerRole, setViewerRole] = useState<string | null>(manage)
  const isOwner = viewerRole === 'owner'
  const isAdmin = canManage(viewerRole)

  /** Null until the first load answers. */
  const [members, setMembers] = useState<RosterMember[] | null>(null)
  const [invitations, setInvitations] = useState<Invitation[]>([])
  const [success, setSuccess] = useState('')
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)

  /** Whether the org's public page lists the signed-in member; null until loaded. */
  const [listed, setListed] = useState<boolean | null>(null)

  const [addEmails, setAddEmails] = useState('')
  const [addRole, setAddRole] = useState('member')
  const [pendingAdds, setPendingAdds] = useState<{ id: string; email: string; role: string }[]>([])

  const [inviteEmail, setInviteEmail] = useState('')
  const [inviteRole, setInviteRole] = useState('member')
  const [copied, setCopied] = useState('')

  /** The members, pending invitations, and the viewer's role, in one request. */
  async function loadRoster(slug: string) {
    const res = await fetch(`/api/accounts/${slug}/roster`, { credentials: 'include' })
    if (!res.ok) {
      setMembers([])
      return
    }
    const body = (await res.json()) as {
      viewer: { role: string | null }
      members: RosterMember[]
      invitations: Invitation[]
    }
    setViewerRole(body.viewer.role)
    setMembers(body.members)
    setInvitations(body.invitations)
  }

  async function loadPendingAdds(slug: string) {
    const res = await fetch(`/api/accounts/${slug}/members/pending`, { credentials: 'include' })
    setPendingAdds(res.ok ? await res.json() : [])
  }

  /** Adds each address: members at once if they have an account here, else on first sign-in. */
  async function handleAddMembers(e: FormEvent) {
    e.preventDefault()
    if (!owner) return
    clearMessages()
    const emails = addEmails
      .split(/[\s,;]+/)
      .map((x) => x.trim())
      .filter(Boolean)
    if (!emails.length) return
    setSubmitting(true)
    const added: string[] = []
    const waiting: string[] = []
    const unsent: string[] = []
    const failed: string[] = []
    try {
      for (const email of emails) {
        const res = await fetch(`/api/accounts/${owner}/members`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email, role: addRole }),
        })
        const body = await res.json().catch(() => ({}))
        if (!res.ok) failed.push(`${email}: ${body.error ?? 'failed'}`)
        else if (body.status === 'pending') {
          waiting.push(email)
          if (!body.emailed) unsent.push(`${email} (${body.emailError ?? 'not sent'})`)
        } else added.push(body.name ?? email)
      }
    } finally {
      setSubmitting(false)
    }
    const parts = []
    if (added.length) parts.push(`Added ${added.join(', ')}.`)
    if (waiting.length) parts.push(`${waiting.join(', ')} will join when they sign in to Underlay.`)
    // Addresses that failed stay in the field to fix and retry.
    setAddEmails(failed.map((f) => f.split(':')[0]).join(', '))
    const problems = [...failed]
    if (unsent.length)
      problems.push(`Added, but the sign-in email didn't go out to ${unsent.join(', ')}`)
    if (parts.length) setSuccess(parts.join(' '))
    if (problems.length) setError(problems.join('; '))
    // The signed-in context too: a KF admin may have added themselves, and their membership
    // decides the settings menu.
    await Promise.all([loadRoster(owner), loadPendingAdds(owner), revalidator.revalidate()])
  }

  async function handleRemovePendingAdd(id: string) {
    if (!owner) return
    clearMessages()
    const res = await fetch(`/api/accounts/${owner}/members/pending/${id}`, {
      method: 'DELETE',
      credentials: 'include',
    })
    if (!res.ok) setError('Failed to remove.')
    await loadPendingAdds(owner)
  }

  async function loadListed(slug: string) {
    const res = await fetch(`/api/accounts/${slug}/members`, { credentials: 'include' })
    const rows = res.ok ? ((await res.json()) as { you?: boolean; public?: boolean }[]) : []
    setListed(rows.find((r) => r.you)?.public ?? false)
  }

  const allowed = member !== null || manage !== null
  useEffect(() => {
    if (!owner || !allowed) return
    loadRoster(owner)
    if (member) loadListed(owner)
    if (isAdmin) loadPendingAdds(owner)
  }, [owner, allowed, member, isAdmin])

  // Neither a member nor a KF admin: send them to the public page. In an effect, not
  // during render.
  const notMember = !!currentUser && !allowed
  useEffect(() => {
    if (notMember) window.location.href = `/${owner}`
  }, [notMember, owner])
  if (notMember) return null

  function clearMessages() {
    setSuccess('')
    setError('')
  }

  async function handleChangeRole(memberId: string, role: string) {
    if (!owner) return
    clearMessages()
    const res = await fetch(`/api/accounts/${owner}/members/${memberId}`, {
      method: 'PATCH',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role }),
    })
    if (!res.ok) setError(await errorOf(res, 'Failed to update role.'))
    else setSuccess('Role updated.')
    await loadRoster(owner)
  }

  async function handleRemoveMember(memberId: string) {
    if (!owner) return
    clearMessages()
    const res = await fetch(`/api/accounts/${owner}/members/${memberId}`, {
      method: 'DELETE',
      credentials: 'include',
    })
    if (!res.ok) setError(await errorOf(res, 'Failed to remove member.'))
    else setSuccess('Member removed.')
    await loadRoster(owner)
  }

  async function handleSetListed(value: boolean) {
    clearMessages()
    const res = await fetch(`/api/accounts/${owner}/members/me`, {
      method: 'PUT',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ public: value }),
    })
    if (!res.ok) {
      setError('Failed to change how your membership is shown.')
      return
    }
    setListed(value)
    setSuccess(
      value
        ? 'Your name is now listed on the organization page.'
        : 'Your membership is now hidden.',
    )
  }

  async function handleLeaveOrg() {
    const mine = members?.find((m) => m.userId === currentUser?.id)
    if (!owner || !mine) return
    clearMessages()
    const res = await fetch(`/api/accounts/${owner}/members/${mine.id}`, {
      method: 'DELETE',
      credentials: 'include',
    })
    if (!res.ok) setError(await errorOf(res, 'Failed to leave organization.'))
    else window.location.href = '/dashboard'
  }

  async function handleInviteMember(e: FormEvent) {
    e.preventDefault()
    if (!owner) return
    clearMessages()
    setSubmitting(true)
    try {
      const res = await fetch(`/api/accounts/${owner}/invitations`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: inviteEmail, role: inviteRole }),
      })
      if (!res.ok) {
        setError(await errorOf(res, 'Failed to create the invitation.'))
      } else {
        // KF Auth emails it; if that fails, the link below still works.
        const id = ((await res.json().catch(() => ({}))) as { id?: string }).id
        const emailed = id ? await emailInvitation(id) : 'no invitation id came back'
        if (emailed === true) setSuccess(`Emailed an invitation to ${inviteEmail}.`)
        else
          setError(
            `Invitation created for ${inviteEmail}, but the email didn't go out (${emailed}). Copy its link below and send it yourself.`,
          )
        setInviteEmail('')
        await loadRoster(owner)
      }
    } finally {
      setSubmitting(false)
    }
  }

  /** Has KF Auth email the invitation: true, or why not. */
  async function emailInvitation(invitationId: string): Promise<true | string> {
    const res = await fetch(`/api/accounts/${owner}/invitations/${invitationId}/email`, {
      method: 'POST',
      credentials: 'include',
    })
    if (res.ok) return true
    const body = await res.json().catch(() => ({}))
    return body.error ?? 'the email service did not answer'
  }

  async function handleEmailAgain(invitationId: string, email: string) {
    clearMessages()
    const emailed = await emailInvitation(invitationId)
    if (emailed === true) setSuccess(`Emailed the invitation to ${email} again.`)
    else setError(`The email didn't go out (${emailed}).`)
  }

  async function copyInviteLink(invitationId: string) {
    const link = `${window.location.origin}/invitations/accept?invitation=${encodeURIComponent(invitationId)}`
    await navigator.clipboard.writeText(link)
    setCopied(invitationId)
  }

  async function handleCancelInvitation(invitationId: string) {
    if (!owner) return
    clearMessages()
    const res = await fetch(`/api/accounts/${owner}/invitations/${invitationId}`, {
      method: 'DELETE',
      credentials: 'include',
    })
    if (!res.ok) setError(await errorOf(res, 'Failed to cancel invitation.'))
    else setSuccess('Invitation canceled.')
    await loadRoster(owner)
  }

  const pendingInvitations = invitations

  return (
    <SettingsLayout
      crumb={
        <nav>
          <Link to={`/${owner}`} className="text-link hover:underline">
            {owner}
          </Link>{' '}
          <span className="text-ink-muted">/</span> <span className="text-ink-muted">settings</span>
        </nav>
      }
      title="Members"
      description="Who can push to and administer this organization's collections."
      groups={orgSettingsRail(owner!)}
    >
      {success && (
        <Alert variant="success" className="mb-4">
          {success}
        </Alert>
      )}
      {error && (
        <Alert variant="error" className="mb-4">
          {error}
        </Alert>
      )}

      <div className="mb-6 space-y-2" aria-busy={members === null}>
        {members === null &&
          [0, 1].map((i) => (
            <div
              key={i}
              className="border-rule rounded-surface bg-parchment-dark/40 h-[58px] animate-pulse border"
            />
          ))}
        {members?.map((m) => (
          <div
            key={m.id}
            className="border-rule rounded-surface flex items-center justify-between border p-3"
          >
            <div className="flex items-center gap-3">
              <span className="text-sm font-medium">{m.name ?? m.userId}</span>
              <span className="text-ink-muted text-xs">{m.email}</span>
              {isOwner && m.userId !== currentUser.id ? (
                <select
                  value={m.role}
                  onChange={(e) => handleChangeRole(m.id, e.target.value)}
                  className="bg-parchment border-rule rounded-control cursor-pointer border px-1.5 py-0.5 text-xs"
                >
                  <option value="member">Member</option>
                  <option value="admin">Admin</option>
                  <option value="owner">Owner</option>
                </select>
              ) : (
                <Badge>{m.role}</Badge>
              )}
            </div>
            <div className="flex items-center gap-2">
              {isAdmin && m.userId !== currentUser.id && (isOwner || m.role !== 'owner') && (
                <Button variant="dangerLink" size="sm" onClick={() => handleRemoveMember(m.id)}>
                  Remove
                </Button>
              )}
            </div>
          </div>
        ))}
      </div>

      {member && (
        <div className="border-rule mb-6 border-t pt-6">
          <h3 className="text-ink-muted mb-2 text-xs font-semibold">Your membership</h3>
          <p className="text-ink-muted mb-3 text-sm">
            Members are hidden from people outside the organization unless they choose to be listed.
            A listed member's name appears on the organization page; roles are never shown there.
          </p>
          {listed !== null && (
            <div className="flex items-center gap-3">
              <span className="text-sm">{listed ? 'Listed publicly' : 'Hidden'}</span>
              <Button variant="link" size="sm" onClick={() => handleSetListed(!listed)}>
                {listed ? 'Hide my membership' : 'List my name publicly'}
              </Button>
            </div>
          )}
        </div>
      )}

      {isAdmin && (
        <div className="border-rule mb-6 space-y-3 border-t pt-6">
          <h3 className="text-ink-muted text-xs font-semibold">Add members</h3>
          <p className="text-ink-muted text-sm">
            Anyone with an Underlay account joins at once. Anyone else gets an email with a link to
            sign in, and joins when they do. They can leave at any time.
          </p>
          <form onSubmit={handleAddMembers} className="flex flex-wrap items-end gap-3">
            <div className="min-w-0 flex-[1_1_16rem]">
              <label htmlFor="addEmails" className="mb-1 block text-xs font-medium">
                Email addresses
              </label>
              <Input
                id="addEmails"
                value={addEmails}
                onChange={(e) => setAddEmails(e.target.value)}
                required
                placeholder="ada@example.org, alan@example.org"
              />
            </div>
            <div>
              <label htmlFor="addRole" className="mb-1 block text-xs font-medium">
                Role
              </label>
              <select
                id="addRole"
                value={addRole}
                onChange={(e) => setAddRole(e.target.value)}
                className="bg-parchment border-rule focus:border-ink rounded-control cursor-pointer border px-3 py-2 text-sm focus:outline-none"
              >
                <option value="member">Member</option>
                {isOwner && <option value="admin">Admin</option>}
              </select>
            </div>
            <Button type="submit" disabled={submitting} className="whitespace-nowrap">
              {submitting ? 'Adding…' : 'Add'}
            </Button>
          </form>
          {pendingAdds.length > 0 && (
            <div className="space-y-2 pt-2">
              <p className="text-ink-muted text-xs">Joining when they first sign in</p>
              {pendingAdds.map((p) => (
                <div
                  key={p.id}
                  className="border-rule rounded-surface flex items-center justify-between border border-dashed p-3"
                >
                  <div className="flex items-center gap-3">
                    <span className="font-mono text-sm">{p.email}</span>
                    <Badge>{p.role}</Badge>
                  </div>
                  <Button
                    variant="dangerLink"
                    size="sm"
                    onClick={() => handleRemovePendingAdd(p.id)}
                  >
                    Remove
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {isAdmin && (
        <div className="border-rule space-y-4 border-t pt-6">
          <h3 className="text-ink-muted text-xs font-semibold">Invite with a link</h3>
          <p className="text-ink-muted text-sm">
            For an owner, or anyone who should accept first. They get an email from Knowledge
            Futures with a link; you can also copy it and send it yourself.
          </p>
          <form onSubmit={handleInviteMember} className="flex items-end gap-3">
            <div className="flex-1">
              <label htmlFor="inviteEmail" className="mb-1 block text-xs font-medium">
                Email
              </label>
              <Input
                type="email"
                id="inviteEmail"
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
                required
                placeholder="user@example.com"
              />
            </div>
            <div>
              <label htmlFor="inviteRole" className="mb-1 block text-xs font-medium">
                Role
              </label>
              <select
                id="inviteRole"
                value={inviteRole}
                onChange={(e) => setInviteRole(e.target.value)}
                className="bg-parchment border-rule focus:border-ink rounded-control cursor-pointer border px-3 py-2 text-sm focus:outline-none"
              >
                <option value="member">Member</option>
                <option value="admin">Admin</option>
                {isOwner && <option value="owner">Owner</option>}
              </select>
            </div>
            <Button type="submit" disabled={submitting} className="whitespace-nowrap">
              {submitting ? 'Sending…' : 'Invite'}
            </Button>
          </form>
        </div>
      )}

      {pendingInvitations.length > 0 && (
        <div className="border-rule mt-6 border-t pt-6">
          <h3 className="text-ink-muted mb-2 text-xs font-semibold">Pending Invitations</h3>
          <div className="space-y-2">
            {pendingInvitations.map((inv) => (
              <div
                key={inv.id}
                className="border-rule rounded-surface flex items-center justify-between border border-dashed p-3"
              >
                <div className="flex items-center gap-3">
                  <span className="font-mono text-sm">{inv.email}</span>
                  <Badge>{inv.role}</Badge>
                  {inv.expiresAt && (
                    <span className="text-ink-muted text-xs">
                      Expires {formatDate(inv.expiresAt)}
                    </span>
                  )}
                </div>
                {isAdmin && (
                  <div className="flex items-center gap-3">
                    <Button
                      variant="link"
                      size="sm"
                      onClick={() => handleEmailAgain(inv.id, inv.email)}
                    >
                      Email again
                    </Button>
                    <Button variant="link" size="sm" onClick={() => copyInviteLink(inv.id)}>
                      {copied === inv.id ? 'Copied' : 'Copy link'}
                    </Button>
                    <Button
                      variant="dangerLink"
                      size="sm"
                      onClick={() => handleCancelInvitation(inv.id)}
                    >
                      Cancel
                    </Button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {member && member !== 'owner' && (
        <div className="border-rule mt-6 border-t pt-4">
          <details className="group">
            <summary className="cursor-pointer text-sm text-red-700 hover:underline">
              Leave this organization…
            </summary>
            <div className="mt-3 space-y-3">
              <p className="text-ink-muted text-sm">
                You will lose access to this organization's private collections and settings. An
                admin will need to re-invite you to rejoin.
              </p>
              <Button variant="danger" onClick={handleLeaveOrg}>
                Leave organization
              </Button>
            </div>
          </details>
        </div>
      )}
    </SettingsLayout>
  )
}
