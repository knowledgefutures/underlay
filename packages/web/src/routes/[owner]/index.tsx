import { useMemo } from 'react'
import { useLoaderData, useParams, useSearchParams } from 'react-router'

import BaseLayout from '~/components/BaseLayout'
import {
  AboutSection,
  ActivityList,
  CollectionsBrowser,
  MembersSection,
  NoCollections,
  type OrgAccount,
  type OrgActivity,
  type OrgCollection,
  OrgHeader,
  orgSummary,
  type OrgMember,
  type OrgTab,
  PinnedCards,
  UsedBySidebar,
  UseThisData,
} from '~/components/org-page'
import { EmptyState } from '~/components/ui'
import { UsedByList, type UseView } from '~/components/uses'
import { useAppContext } from '~/lib/app-context'
import { useIsOwner } from '~/lib/use-is-owner'

/** Search, sort and tags show from this many collections; fewer read at a glance. */
const CONTROLS_FROM = 5

export default function OwnerPage() {
  const { owner } = useParams()
  const [params] = useSearchParams()
  const { currentUser } = useAppContext()
  const { account, collections, members, activity, usedBy, origin } = useLoaderData() as {
    account: OrgAccount
    collections: OrgCollection[]
    members: OrgMember[]
    activity: OrgActivity[]
    usedBy: { count: number; uses: UseView[]; pinned: string[] }
    origin: string
  }

  const role: string | undefined = currentUser?.orgs?.find((o: any) => o.slug === owner)?.role
  const isMember = role !== undefined
  // Owners and admins: they change the page's pins and declare uses for the org.
  const isOrgAdmin = role === 'owner' || role === 'admin'
  // Members and KF admins see the settings link.
  const canManage = useIsOwner(owner)
  const slug = account.slug

  const pinned = useMemo(
    () =>
      collections
        .filter((c) => c.pinned !== null)
        .sort((a, b) => (a.pinned ?? 0) - (b.pinned ?? 0)),
    [collections],
  )

  // A tab shows only when there is something in it.
  const tabs: { id: OrgTab; label: string; count?: number }[] = [
    { id: 'overview', label: 'Overview' },
  ]
  if (collections.length)
    tabs.push({ id: 'collections', label: 'Collections', count: collections.length })
  // Members see it empty too, to declare the first.
  if (usedBy.count || isMember) tabs.push({ id: 'used-by', label: 'Used by', count: usedBy.count })
  if (members.length) tabs.push({ id: 'members', label: 'Members', count: members.length })
  if (activity.length) tabs.push({ id: 'activity', label: 'Activity' })
  const asked = params.get('tab') as OrgTab | null
  const tab: OrgTab = tabs.some((t) => t.id === asked) ? asked! : 'overview'

  // The command line example: a pinned collection, else the largest.
  const example =
    pinned.find((c) => c.latestVersion) ??
    collections
      .filter((c) => c.latestVersion)
      .sort((a, b) => (b.recordCount ?? 0) - (a.recordCount ?? 0))[0] ??
    null

  // Every org's page has the same shape: the collections it pinned, if any, two to a
  // row, then all of them, as the same cards.
  const list = (
    <CollectionsBrowser
      owner={slug}
      collections={collections}
      newCollection={isMember}
      controls={collections.length >= CONTROLS_FROM}
    />
  )
  let main: React.ReactNode
  if (tab === 'collections') {
    main = list
  } else if (tab === 'used-by') {
    main = (
      <UsedByList
        uses={usedBy.uses}
        heading={`Built using ${account.displayName}'s collections`}
        org={slug}
        orgName={account.displayName}
        members={isMember}
        action={
          isMember
            ? {
                // Only owners and admins can declare one for the org; members declare their own.
                to: isOrgAdmin ? `/uses/new?for=${slug}` : '/uses/new',
                label: 'Declare new use',
              }
            : null
        }
        empty={
          <EmptyState>
            Nothing is listed as built using {account.displayName}'s collections yet.
          </EmptyState>
        }
      />
    )
  } else if (tab === 'members') {
    main = <MembersSection owner={slug} members={members} />
  } else if (tab === 'activity') {
    main = <ActivityList owner={slug} activity={activity} />
  } else if (collections.length === 0) {
    main = <NoCollections member={isMember} owner={slug} />
  } else {
    main = (
      <div className="flex flex-col gap-10">
        {pinned.length > 0 && (
          <section>
            <h2 className="text-ink-muted mb-3 text-xs font-semibold tracking-wide uppercase">
              Pinned
            </h2>
            <PinnedCards owner={slug} collections={pinned} />
          </section>
        )}
        {list}
      </div>
    )
  }

  return (
    <BaseLayout>
      <OrgHeader
        account={account}
        tabs={tabs}
        tab={tab}
        canManage={canManage}
        summary={orgSummary(collections)}
      />
      <div className="mx-auto flex max-w-5xl flex-wrap items-start gap-x-10 gap-y-10 px-4 pt-8 pb-12">
        <div className="min-w-0 flex-[999_1_36rem]">{main}</div>
        {/* Used by takes the page's width, for its cards: no sidebar beside it. */}
        <aside
          className={`min-w-0 flex-[1_1_16rem] flex-col gap-8 ${tab === 'used-by' ? 'hidden' : 'flex'}`}
        >
          {account.bio && <AboutSection bio={account.bio} />}
          {usedBy.count > 0 && (
            <UsedBySidebar
              owner={slug}
              pinned={usedBy.pinned
                .map((id) => usedBy.uses.find((u) => u.id === id))
                .filter((u): u is UseView => !!u)}
              total={usedBy.count}
              editPins={isOrgAdmin}
            />
          )}
          {members.length > 0 && tab !== 'members' && (
            <MembersSection owner={slug} members={members} limit={8} />
          )}
          <UseThisData owner={slug} example={example} origin={origin} />
          {activity.length > 0 && tab !== 'activity' && (
            <ActivityList owner={slug} activity={activity} limit={5} />
          )}
        </aside>
      </div>
    </BaseLayout>
  )
}
