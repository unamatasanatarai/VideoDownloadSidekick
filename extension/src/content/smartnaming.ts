import { formatFilename } from "../shared/naming.js";
import { getSettings, getSmartNamingRules, saveSmartNamingRules } from "../shared/storage.js";
import type { SmartNamingRule } from "../shared/types.js";

const ruleName = document.getElementById("ruleName") as HTMLInputElement;
const rulePattern = document.getElementById("rulePattern") as HTMLInputElement;
const ruleTemplate = document.getElementById("ruleTemplate") as HTMLInputElement;
const addRuleBtn = document.getElementById("addRuleBtn") as HTMLButtonElement;
const testUrl = document.getElementById("testUrl") as HTMLInputElement;
const testTitle = document.getElementById("testTitle") as HTMLInputElement;
const previewOut = document.getElementById("previewOut")!;
const rulesList = document.getElementById("rulesList")!;

let rules: SmartNamingRule[] = [];

function updatePreview(): void {
  previewOut.textContent = formatFilename(
    {
      title: testTitle.value,
      pageUrl: testUrl.value,
      width: 1920,
      height: 1080,
      ext: "mp4",
      vcodec: "h264",
      acodec: "aac"
    },
    rules,
    true
  );
}

async function render(): Promise<void> {
  const settings = await getSettings();
  document.documentElement.setAttribute("data-theme", settings.theme);
  rules = await getSmartNamingRules();
  rulesList.replaceChildren();
  for (const r of rules) {
    const row = document.createElement("div");
    row.className = "card";
    row.style.gridTemplateColumns = "1fr auto";

    const info = document.createElement("div");
    const nameEl = document.createElement("strong");
    nameEl.textContent = r.name;
    const patEl = document.createElement("code");
    patEl.textContent = r.pattern;
    const tmplEl = document.createElement("code");
    tmplEl.textContent = r.template;
    info.append(nameEl, " — ", patEl, " → ", tmplEl);

    const del = document.createElement("button");
    del.className = "btn-danger";
    del.textContent = "Delete";
    del.addEventListener("click", async () => {
      rules = rules.filter((x) => x.id !== r.id);
      await saveSmartNamingRules(rules);
      render();
    });
    row.append(info, del);
    rulesList.appendChild(row);
  }
  updatePreview();
}

addRuleBtn.addEventListener("click", async () => {
  if (!rulePattern.value.trim() || !ruleTemplate.value.trim()) return;
  rules.push({
    id: crypto.randomUUID(),
    name: ruleName.value.trim() || "Rule",
    enabled: true,
    pattern: rulePattern.value.trim(),
    isRegex: false,
    template: ruleTemplate.value.trim()
  });
  await saveSmartNamingRules(rules);
  ruleName.value = "";
  rulePattern.value = "";
  render();
});

testUrl.addEventListener("input", updatePreview);
testTitle.addEventListener("input", updatePreview);
render();
