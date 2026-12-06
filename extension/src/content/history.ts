import { clearHistory, getSettings, listHistoryEntries, removeHistoryEntry } from "../shared/storage.js";

const searchInput = document.getElementById("search") as HTMLInputElement;
const statusFilter = document.getElementById("statusFilter") as HTMLSelectElement;
const clearBtn = document.getElementById("clearBtn") as HTMLButtonElement;
const listEl = document.getElementById("list")!;

async function render(): Promise<void> {
  const settings = await getSettings();
  document.documentElement.setAttribute("data-theme", settings.theme);

  const q = searchInput.value.trim().toLowerCase();
  const status = statusFilter.value;
  const entries = (await listHistoryEntries()).filter((e) => {
    if (status !== "all" && e.status !== status) return false;
    if (q && !e.title.toLowerCase().includes(q) && !e.domain.toLowerCase().includes(q)) return false;
    return true;
  });

  listEl.replaceChildren();
  if (entries.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "No history entries match your filter.";
    listEl.appendChild(empty);
    return;
  }

  for (const e of entries) {
    const row = document.createElement("div");
    row.className = "card";
    row.style.gridTemplateColumns = "1fr auto";

    const info = document.createElement("div");
    const titleEl = document.createElement("div");
    titleEl.className = "card-title";
    titleEl.textContent = e.filename;

    const meta = document.createElement("div");
    meta.className = "meta";
    const statusPill = document.createElement("span");
    statusPill.className = "pill";
    statusPill.textContent = e.status;
    const domainPill = document.createElement("span");
    domainPill.className = "pill";
    domainPill.textContent = e.domain;
    const dateSpan = document.createElement("span");
    dateSpan.textContent = new Date(e.finishedAt).toLocaleString();

    meta.append(statusPill, domainPill, dateSpan);
    info.append(titleEl, meta);

    const delBtn = document.createElement("button");
    delBtn.className = "btn-danger";
    delBtn.textContent = "Remove";
    delBtn.addEventListener("click", async () => {
      await removeHistoryEntry(e.id);
      render();
    });
    row.append(info, delBtn);
    listEl.appendChild(row);
  }
}

searchInput.addEventListener("input", render);
statusFilter.addEventListener("change", render);
clearBtn.addEventListener("click", async () => {
  await clearHistory();
  render();
});

render();
