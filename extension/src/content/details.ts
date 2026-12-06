import { PROTOCOL_VERSION, type MediaGroup } from "../shared/types.js";
import { redactHeaders } from "../shared/validators.js";
import { getSettings } from "../shared/storage.js";

const out = document.getElementById("output")!;

async function load(): Promise<void> {
  const settings = await getSettings();
  document.documentElement.setAttribute("data-theme", settings.theme);

  const params = new URLSearchParams(location.search);
  const groupId = params.get("groupId");
  const res = (await browser.runtime.sendMessage({
    v: PROTOCOL_VERSION,
    channel: "content_to_service",
    type: "get_tab_media",
    allTabs: true
  })) as { groups: MediaGroup[] };

  const group = (res?.groups ?? []).find((g) => g.id === groupId) ?? res?.groups?.[0];
  if (!group) {
    out.textContent = "Media group not found.";
    return;
  }

  const sanitized = {
    ...group,
    variants: group.variants.map((v) => ({
      ...v,
      sources: v.sources.map((s) => ({
        ...s,
        requestHeaders: redactHeaders(s.requestHeaders)
      }))
    }))
  };

  out.textContent = JSON.stringify(sanitized, null, 2);
}

load();
