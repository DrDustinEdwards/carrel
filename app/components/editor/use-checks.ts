// The checks the Publish dialog gates on, worked out from the text in the editor: search and sharing, alt text, the
// chart check and the open flags. Required ones block a publish (writeToSite refuses the same things); the rest advise.

import { useEffect, useMemo, useState } from "react";

import { splitSource } from "@drdustinedwards/site-helpers/frontmatter";
import type { GateCheck } from "capsomer/react/publish-gate";
import type { ChartFinding } from "~/lib/chart-check.client";
import type { EditorData } from "~/lib/editor/page.server";
import { featureImageFault, imagesWithoutAlt, searchFieldFaults, seoCheck } from "~/lib/seo-checks";

export function useEditorChecks(data: EditorData, source: string) {
  const seo = useMemo(
    () =>
      seoCheck(data.project.siteId, source, {
        kind: data.kind,
        origin: data.origin,
        path: data.address,
        searchFields: data.searchFields,
      }),
    [source, data.kind, data.project.siteId, data.origin, data.address, data.searchFields],
  );
  // The chart check runs on Prelum's own chart code, loaded only when the text holds a chart, a moment
  // after the typing stops (lib/chart-check.client.ts).
  const body = splitSource(source).body;
  const hasChart = body.includes(":::chart");
  const [checkedFindings, setChartFindings] = useState<ChartFinding[]>([]);
  const chartFindings = hasChart ? checkedFindings : [];
  useEffect(() => {
    if (!hasChart) return;
    let live = true;
    const timer = setTimeout(() => {
      void import("~/lib/chart-check.client").then(
        (m) => live && setChartFindings(m.checkCharts(body)),
      );
    }, 800);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [body, hasChart]);
  // Open flags never stop a publish here (checks and reviewers flag, they do not decide), so each is advisory.
  const gateChecks: GateCheck[] = data.flags.map((f) => ({
    id: `flag-${f.id}`,
    name: "Flag",
    required: false,
    ok: f.status !== "open",
    cause: f.message,
    pass: "Dismissed",
    href: "#flags",
    fix: "Change the text, or dismiss the flag.",
  }));
  // An image with no alt text blocks the publish (writeToSite refuses it too), one required check per image.
  for (const [i, image] of imagesWithoutAlt(source).entries()) {
    gateChecks.push({
      id: `alt-${i}`,
      name: "Alt text",
      required: true,
      ok: false,
      cause: `${image.src || image.excerpt} has no alt text (line ${image.line})`,
      pass: "Every image has alt text",
      href: "#seo",
      fix: "Describe what the image shows, in a sentence.",
    });
  }
  // A share image with no alt text and a canonical that is not a full https address block it too (writeToSite refuses them).
  for (const fault of seo ? searchFieldFaults(splitSource(source).front, data.searchFields) : []) {
    gateChecks.push({
      id: `search-${fault.field}`,
      name: fault.field === "imageAlt" ? "Share image alt text" : "Canonical address",
      required: true,
      ok: false,
      cause: fault.message,
      pass: "Sound",
      href: "#search-fields",
      fix:
        fault.field === "imageAlt"
          ? "Describe the share image, or remove it."
          : "Enter the original's full https:// address, or clear the box.",
    });
  }
  // A feature image with no alt text blocks it too, unless marked decorative (the site refuses it).
  const featureFault = featureImageFault(splitSource(source).front, data.postFields);
  if (featureFault) {
    gateChecks.push({
      id: "post-featureImageAlt",
      name: "Feature image alt text",
      required: true,
      ok: false,
      cause: featureFault,
      pass: "Sound",
      href: "#post-fields",
      fix: "Describe the feature image, mark it decorative, or remove it.",
    });
  }
  // The other search and sharing checks are advisory: the gate names each and points to the panel.
  for (const [i, f] of (seo?.findings ?? []).entries()) {
    if (f.check === "image-alt" || f.check === "imageAlt" || f.check === "canonical") continue;
    gateChecks.push({
      id: `seo-${i}`,
      name: "Search and sharing",
      required: false,
      ok: false,
      cause: f.message,
      pass: "Fits",
      href: "#seo",
      fix: "Change the post's details or the image.",
    });
  }

  // The chart check: Prelum's strictCharts problems and its warnings, one advisory line each.
  for (const [i, f] of chartFindings.entries()) {
    gateChecks.push({
      id: `chart-${i}`,
      name: "Chart",
      required: false,
      ok: false,
      cause: `${f.message} (line ${f.line})`,
      pass: "Reads well",
      href: "#write",
      fix: f.strict
        ? "Change the chart's directive: its title, its series or its words."
        : "Change the chart's directive if it helps the reader.",
    });
  }

  return { seo, gateChecks };
}
