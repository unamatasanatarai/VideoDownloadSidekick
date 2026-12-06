export interface DashSegment {
  index: number;
  uri: string;
  durationS: number;
  range?: string;
}

export interface DashRepresentation {
  id: string;
  mimeType: string;
  codecs?: string;
  bandwidth: number;
  width?: number;
  height?: number;
  lang?: string;
  initUri?: string;
  initRange?: string;
  segments: DashSegment[];
}

export interface DashManifest {
  isLive: boolean;
  isProtected: boolean;
  durationS?: number;
  representations: DashRepresentation[];
}

function getAttr(attrsRaw: string, name: string): string | undefined {
  const re = new RegExp(`(?:^|\\s)${name}=["']([^"']*)["']`, "i");
  const m = re.exec(attrsRaw);
  return m?.[1];
}

function getNum(attrsRaw: string, name: string): number | undefined {
  const raw = getAttr(attrsRaw, name);
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

export function parseIsoDuration(raw?: string): number | undefined {
  if (!raw) return undefined;
  const m =
    /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(
      raw.trim()
    );
  if (!m) return undefined;
  const d = Number(m[1] ?? 0);
  const h = Number(m[2] ?? 0);
  const min = Number(m[3] ?? 0);
  const s = Number(m[4] ?? 0);
  return d * 86400 + h * 3600 + min * 60 + s;
}

function resolveDashUri(baseUrl: string, ref: string): string {
  try {
    return new URL(ref.trim(), baseUrl).toString();
  } catch {
    return ref;
  }
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function expandTemplate(
  template: string,
  vars: { RepresentationID: string; Bandwidth: number; Number?: number; Time?: number }
): string {
  return decodeXmlEntities(template)
    .replace(/\$RepresentationID\$/g, vars.RepresentationID)
    .replace(/\$Bandwidth\$/g, String(vars.Bandwidth))
    .replace(/\$Number(?:%0(\d+)d)?\$/g, (_, pad) => {
      const n = String(vars.Number ?? 0);
      return pad ? n.padStart(Number(pad), "0") : n;
    })
    .replace(/\$Time(?:%0(\d+)d)?\$/g, (_, pad) => {
      const t = String(vars.Time ?? 0);
      return pad ? t.padStart(Number(pad), "0") : t;
    })
    .replace(/\$\$/g, "$");
}

interface XmlBlock {
  attrs: string;
  body: string;
}

/** Matches both `<Tag ...>body</Tag>` and self-closing `<Tag .../>` elements. */
function extractBlocks(xml: string, tagName: string): XmlBlock[] {
  const results: XmlBlock[] = [];
  const re = new RegExp(`<${tagName}\\b([^>]*?)(?:\\/>|>([\\s\\S]*?)<\\/${tagName}>)`, "gi");
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    results.push({ attrs: m[1] ?? "", body: m[2] ?? "" });
  }
  return results;
}

/** Removes child blocks so that lookups only see the element's own direct children. */
function stripBlocks(xml: string, tagName: string): string {
  return xml.replace(
    new RegExp(`<${tagName}\\b[^>]*?(?:\\/>|>[\\s\\S]*?<\\/${tagName}>)`, "gi"),
    ""
  );
}

function ownBaseUrl(xmlOwnLevel: string): string | undefined {
  const m = /<BaseURL\b[^>]*>([^<]+)<\/BaseURL>/i.exec(xmlOwnLevel);
  return m?.[1] ? decodeXmlEntities(m[1].trim()) : undefined;
}

function findSegmentTemplate(xmlOwnLevel: string): XmlBlock | undefined {
  return extractBlocks(xmlOwnLevel, "SegmentTemplate")[0];
}

function mimeFromContentType(contentType?: string): string {
  if (!contentType) return "";
  const ct = contentType.toLowerCase();
  if (ct === "audio") return "audio/mp4";
  if (ct === "video") return "video/mp4";
  if (ct === "text") return "text/vtt";
  return "";
}

export function parseDashManifest(xml: string, manifestUrl: string): DashManifest {
  const mpdOpen = /<MPD\b([^>]*)>/i.exec(xml)?.[1] ?? "";
  const mpdType = getAttr(mpdOpen, "type")?.toLowerCase();
  const isLive = mpdType === "dynamic";
  const durationS = parseIsoDuration(getAttr(mpdOpen, "mediaPresentationDuration"));
  const isProtected = /<ContentProtection\b/i.test(xml);

  const mpdOwn = stripBlocks(xml, "Period");
  const mpdBase = ownBaseUrl(mpdOwn);
  const rootBase = mpdBase ? resolveDashUri(manifestUrl, mpdBase) : manifestUrl;

  // Representations with the same id across periods are concatenated (multi-period).
  const byId = new Map<string, DashRepresentation>();
  const order: string[] = [];

  const periods = extractBlocks(xml, "Period");
  const effectivePeriods = periods.length > 0 ? periods : [{ attrs: "", body: xml }];

  for (const period of effectivePeriods) {
    const periodOwn = stripBlocks(period.body, "AdaptationSet");
    const periodBase = ownBaseUrl(periodOwn);
    const pUrl = periodBase ? resolveDashUri(rootBase, periodBase) : rootBase;
    const periodDur =
      parseIsoDuration(getAttr(period.attrs, "duration")) ??
      (effectivePeriods.length === 1 ? durationS : undefined) ??
      0;

    for (const aset of extractBlocks(period.body, "AdaptationSet")) {
      const asetOwn = stripBlocks(aset.body, "Representation");
      const asetBase = ownBaseUrl(asetOwn);
      const aUrl = asetBase ? resolveDashUri(pUrl, asetBase) : pUrl;
      const asetMime =
        getAttr(aset.attrs, "mimeType") ?? mimeFromContentType(getAttr(aset.attrs, "contentType"));
      const asetLang = getAttr(aset.attrs, "lang");
      const asetTemplate = findSegmentTemplate(asetOwn);
      const asetSegmentList = /<SegmentList\b/i.test(asetOwn) ? asetOwn : undefined;

      for (const rep of extractBlocks(aset.body, "Representation")) {
        const id = getAttr(rep.attrs, "id") ?? String(order.length);
        const mimeType = getAttr(rep.attrs, "mimeType") ?? asetMime;
        const codecs = getAttr(rep.attrs, "codecs") ?? getAttr(aset.attrs, "codecs");
        const bandwidth = getNum(rep.attrs, "bandwidth") ?? 0;
        const width = getNum(rep.attrs, "width") ?? getNum(aset.attrs, "width") ?? undefined;
        const height = getNum(rep.attrs, "height") ?? getNum(aset.attrs, "height") ?? undefined;

        const repBaseText = ownBaseUrl(rep.body);
        const repBaseUrl = repBaseText ? resolveDashUri(aUrl, repBaseText) : aUrl;

        const tmpl = findSegmentTemplate(rep.body) ?? asetTemplate;
        const segments: DashSegment[] = [];
        let initUri: string | undefined;
        let initRange: string | undefined;

        if (tmpl) {
          // Representation-level attributes override AdaptationSet-level ones.
          const tmplAttrs = `${asetTemplate && tmpl !== asetTemplate ? asetTemplate.attrs : ""} ${tmpl.attrs}`;
          const pick = (name: string) => getAttr(tmpl.attrs, name) ?? getAttr(tmplAttrs, name);
          const timescale = Number(pick("timescale") ?? 1) || 1;
          const startNumberRaw = Number(pick("startNumber") ?? 1);
          const startNumber = Number.isFinite(startNumberRaw) ? startNumberRaw : 1;
          const mediaTmpl = pick("media") ?? "";
          const initTmpl = pick("initialization");
          const timelineSource = /<SegmentTimeline>/i.test(tmpl.body) ? tmpl.body : (asetTemplate?.body ?? "");

          if (initTmpl) {
            initUri = resolveDashUri(
              repBaseUrl,
              expandTemplate(initTmpl, { RepresentationID: id, Bandwidth: bandwidth })
            );
          }

          const timelineMatch = /<SegmentTimeline>([\s\S]*?)<\/SegmentTimeline>/i.exec(timelineSource);
          if (timelineMatch && timelineMatch[1]) {
            const sTags = [...timelineMatch[1].matchAll(/<S\b([^>]*?)\/?>/gi)];
            let currentTime = 0;
            let segNum = startNumber;
            for (let i = 0; i < sTags.length; i++) {
              const sAttrs = sTags[i]?.[1] ?? "";
              const t = getNum(sAttrs, "t");
              if (t !== undefined) currentTime = t;
              const d = getNum(sAttrs, "d") ?? 0;
              let r = getNum(sAttrs, "r") ?? 0;
              if (r < 0) {
                // Repeat until the next S@t or the end of the period.
                const nextT = getNum(sTags[i + 1]?.[1] ?? "", "t");
                const endT = nextT ?? (periodDur > 0 ? periodDur * timescale : currentTime + d);
                r = d > 0 ? Math.max(0, Math.ceil((endT - currentTime) / d) - 1) : 0;
              }
              for (let k = 0; k <= r && d > 0; k++) {
                segments.push({
                  index: segments.length,
                  uri: resolveDashUri(
                    repBaseUrl,
                    expandTemplate(mediaTmpl, {
                      RepresentationID: id,
                      Bandwidth: bandwidth,
                      Number: segNum,
                      Time: currentTime
                    })
                  ),
                  durationS: d / timescale
                });
                currentTime += d;
                segNum++;
              }
            }
          } else {
            const segDur = Number(pick("duration") ?? 0);
            if (segDur > 0 && periodDur > 0 && mediaTmpl) {
              const segDurS = segDur / timescale;
              const count = Math.ceil(periodDur / segDurS - 1e-9);
              for (let k = 0; k < count; k++) {
                segments.push({
                  index: segments.length,
                  uri: resolveDashUri(
                    repBaseUrl,
                    expandTemplate(mediaTmpl, {
                      RepresentationID: id,
                      Bandwidth: bandwidth,
                      Number: startNumber + k,
                      Time: k * segDur
                    })
                  ),
                  durationS: segDurS
                });
              }
            }
          }
        } else if (/<SegmentList\b/i.test(rep.body) || asetSegmentList) {
          const listXml = /<SegmentList\b/i.test(rep.body) ? rep.body : (asetSegmentList ?? "");
          const initMatch = /<Initialization\b([^>]*?)\/?>/i.exec(listXml);
          if (initMatch?.[1]) {
            const src = getAttr(initMatch[1], "sourceURL");
            initUri = src ? resolveDashUri(repBaseUrl, decodeXmlEntities(src)) : repBaseUrl;
            initRange = getAttr(initMatch[1], "range");
          }
          for (const su of listXml.matchAll(/<SegmentURL\b([^>]*?)\/?>/gi)) {
            const media = getAttr(su[1] ?? "", "media");
            const range = getAttr(su[1] ?? "", "mediaRange");
            const uri = media ? resolveDashUri(repBaseUrl, decodeXmlEntities(media)) : repBaseUrl;
            segments.push({ index: segments.length, uri, durationS: 0, range });
          }
        } else if (/<SegmentBase\b/i.test(rep.body) || repBaseText) {
          // Single-file representation: one request fetches the whole file (init included).
          segments.push({ index: 0, uri: repBaseUrl, durationS: periodDur });
        }

        const existing = byId.get(id);
        if (existing) {
          for (const seg of segments) {
            existing.segments.push({ ...seg, index: existing.segments.length });
          }
        } else {
          byId.set(id, {
            id,
            mimeType,
            codecs,
            bandwidth,
            width,
            height,
            lang: asetLang,
            initUri,
            initRange,
            segments
          });
          order.push(id);
        }
      }
    }
  }

  return {
    isLive,
    isProtected,
    durationS,
    representations: order.map((id) => byId.get(id)!)
  };
}

export function isAudioRepresentation(rep: DashRepresentation): boolean {
  if (rep.mimeType.startsWith("audio/")) return true;
  if (rep.mimeType.startsWith("video/")) return false;
  return !rep.width && !rep.height && /mp4a|opus|ac-3|ec-3|vorbis|flac/i.test(rep.codecs ?? "");
}

export function isVideoRepresentation(rep: DashRepresentation): boolean {
  if (rep.mimeType.startsWith("video/")) return true;
  if (rep.mimeType.startsWith("audio/") || rep.mimeType.startsWith("text/")) return false;
  return Boolean(rep.width || rep.height) || /avc|hvc|hev|vp0?9|av01/i.test(rep.codecs ?? "");
}
