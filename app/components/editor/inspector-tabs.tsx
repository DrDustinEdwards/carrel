// The editor inspector's tabs that are only their data: the publish checks and flags, and search and sharing.

import {
  PublishButton,
  PublishGate,
  gateStates,
  type GateCheck,
  type GateSite,
} from "capsomer/react/publish-gate";
import { Panel } from "capsomer/react/panel";
import { FlagsPanel } from "~/components/editor/flags-panel";
import { SearchFields } from "~/components/editor/search-fields";
import { SearchSharingPanel } from "~/components/editor/search-sharing";
import type { EditorData } from "~/lib/editor/page.server";
import type { SeoCheck } from "~/lib/seo-checks";

export function ChecksTab({
  data,
  gateChecks,
  gateSite,
  onSite,
  busy,
  hydrated,
  onPublish,
  onUnpublish,
  onDismiss,
}: {
  data: EditorData;
  gateChecks: GateCheck[];
  gateSite: GateSite;
  onSite: boolean;
  busy: boolean;
  hydrated: boolean;
  onPublish: () => void;
  onUnpublish: () => void;
  onDismiss: (button: HTMLElement | null, flag: number) => void;
}) {
  return (
    <div className="cap-stack" data-gap="6">
      {onSite && data.canPublish && hydrated ? (
        <>
          <PublishButton
            gateId="publish-gate"
            site={gateSite}
            state={gateStates([gateSite], gateChecks).overall}
            busy={busy}
            summaryId="publish-gate-sum"
            size="default"
            onPublish={onPublish}
            onUnpublish={onUnpublish}
          />
          <PublishGate
            id="publish-gate"
            summaryId="publish-gate-sum"
            label="Publish checks"
            sites={[gateSite]}
            checks={gateChecks}
            actions="none"
          />
        </>
      ) : null}
      {data.flags.length > 0 || data.aiDrafts.length > 0 || data.transcriptDrafts.length > 0 ? (
        <FlagsPanel
          flags={data.flags}
          aiDrafts={data.aiDrafts}
          transcriptDrafts={data.transcriptDrafts}
          canPublish={data.canDismiss}
          onDismiss={onDismiss}
        />
      ) : null}
    </div>
  );
}

export function SearchTab({
  data,
  seo,
  source,
  setSource,
  readOnly,
}: {
  data: EditorData;
  seo: SeoCheck;
  source: string;
  setSource: (source: string) => void;
  readOnly: boolean;
}) {
  return (
    <div className="cap-stack" data-gap="6">
      {data.searchFields.length > 0 ? (
        <SearchFields
          source={source}
          onChange={setSource}
          readOnly={readOnly}
          listed={data.searchFields}
          site={data.project.siteId}
          origin={data.origin}
          media={data.media}
        />
      ) : null}
      <SearchSharingPanel check={seo} />
      {data.search ? (
        <Panel title="Search" src={`${data.search.start} to ${data.search.end}`} size="sm">
          <dl className="app-facts">
            <dt>Clicks</dt>
            <dd className="cap-num">{data.search.clicks}</dd>
            <dt>Impressions</dt>
            <dd className="cap-num">{data.search.impressions}</dd>
            <dt>Position</dt>
            <dd className="cap-num">{data.search.position}</dd>
          </dl>
        </Panel>
      ) : null}
    </div>
  );
}
