import { backupName, exportTree, importFolder, writeExport, zipExport } from "./workspace-transfer.js";

const formatSize = (bytes) => {
  const units = ["Б", "Кб", "Мб", "Гб", "Тб"];
  let size = bytes, unit = 0;
  while (size >= 1000 && unit < units.length - 1) {
    size /= 1000;
    unit++;
  }
  return new Intl.NumberFormat("ru", { maximumFractionDigits: unit ? 1 : 0 })
    .format(size) + "\u00a0" + units[unit];
};

const element = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
};

export function storagePanel(panel, api) {
  const isOpen = () => panel.isConnected && panel.closest("dialog").open;
  panel.classList.add("storage-panel");
  const controls = [];
  const status = element("p", "", "storage-status");
  status.setAttribute("role", "status");
  const usage = element("section", "", "storage-usage");
  const summary = element("p", "Проверяем хранилище…");
  const meter = element("progress");
  meter.hidden = true;
  meter.max = 1;
  meter.setAttribute("aria-label", "Заполнение хранилища сайта");
  const rows = element("dl");
  const protection = element("small");
  usage.append(element("h3", "Место в браузере"), summary, meter, rows, protection);
  panel.append(usage, status);

  let busy = false;
  function action(label, run, className = "option") {
    const button = element("button", label, className);
    button.type = "button";
    controls.push(button);
    button.onclick = () => void perform(run, button);
    return button;
  }
  async function perform(run, control) {
    if (busy) return;
    busy = true;
    controls.forEach((element) => { element.disabled = true; });
    panel.setAttribute("aria-busy", "true");
    const anchor = control.closest("label") || control;
    anchor.after(status);
    status.textContent = "";
    try {
      const message = await run();
      if (message) status.textContent = message;
    } catch (error) {
      if (error.name !== "AbortError")
        status.textContent = error.name === "QuotaExceededError"
          ? "Браузеру не хватило места. Выгрузите файлы и освободите место."
          : error.message || "Не удалось выполнить действие.";
    } finally {
      panel.removeAttribute("aria-busy");
      controls.forEach((element) => { element.disabled = false; });
      busy = false;
    }
  }

  async function refresh() {
    const [stats, estimate, persistent] = await Promise.all([
      api.stats(),
      navigator.storage?.estimate?.().catch(() => undefined),
      navigator.storage?.persisted?.().catch(() => undefined),
    ]);
    if (!isOpen()) return;
    summary.textContent = estimate?.quota
      ? "Сайт использует примерно " + formatSize(estimate.usage || 0) +
        " из " + formatSize(estimate.quota) + " по оценке браузера."
      : "Браузер не сообщил общую квоту сайта.";
    meter.hidden = !estimate?.quota;
    if (estimate?.quota) meter.value = Math.min(1, (estimate.usage || 0) / estimate.quota);
    rows.replaceChildren();
    for (const [label, bytes, count] of stats)
      rows.append(element("dt", count === undefined ? label : label + " · " + count),
        element("dd", formatSize(bytes)));
    protection.textContent = persistent
      ? "Браузер защищает данные от автоматической очистки при нехватке места."
      : "При нехватке места браузер может автоматически удалить данные сайта.";
    if (protect) protect.hidden = persistent === true;
  }

  const usageActions = element("div", "", "storage-actions");
  usageActions.append(action("Обновить данные", refresh, "storage-inline"));
  const protect = navigator.storage?.persist
    ? action("Запросить защиту от автоочистки", async () => {
      const granted = await navigator.storage.persist();
      await refresh();
      return granted ? "Защита включена." : "Браузер не разрешил защиту от автоочистки.";
    }, "storage-inline")
    : null;
  if (protect) {
    protect.hidden = true;
    usageActions.append(protect);
  }
  usage.append(usageActions);

  const transfers = element("section");
  transfers.append(element("h3", "Перенос данных"), element("p", api.context));
  panel.insertBefore(transfers, status);
  const scope = element("select");
  scope.add(new Option("Текущий список", "current"));
  scope.add(new Option("Все списки в этом браузере", "all"));
  scope.setAttribute("aria-label", "Какие списки выгружать");
  controls.push(scope);
  const date = () => new Intl.DateTimeFormat("sv-SE", { dateStyle: "short" }).format(new Date());
  async function tree() {
    const bundles = await api.backups(scope.value === "all");
    if (bundles.length === 1) return exportTree(bundles[0].bundle, api.markdown);
    const directories = [], files = [];
    let external = 0;
    for (const { name, bundle } of bundles) {
      const group = await exportTree(bundle, api.markdown);
      external += group.external;
      directories.push(name, ...group.directories.map((path) => name + "/" + path));
      files.push(...group.files.map(({ path, content }) => ({ path: name + "/" + path, content })));
    }
    return { directories, files, external };
  }
  const linksRemaining = (count) => count
    ? " Внешних изображений, которые остались ссылками: " + count + "."
    : "";
  transfers.append(scope);
  if (typeof window.showDirectoryPicker === "function") {
    transfers.append(action("Выгрузить в папку", async () => {
      const parent = await window.showDirectoryPicker({ mode: "readwrite" });
      status.textContent = "Выгружаем файлы…";
      const result = await tree();
      const name = await writeExport(parent, "SpecCraft " + date(), result);
      return "Выгрузка сохранена в папку «" + name + "»." + linksRemaining(result.external);
    }, "primary"));
  } else {
    transfers.append(element("small", "В этом браузере можно скачать ZIP и распаковать его в нужную папку."));
  }
  transfers.append(
    action("Скачать папку как ZIP", async () => {
      status.textContent = "Собираем архив…";
      const result = await tree();
      const archive = await zipExport(result);
      api.download("SpecCraft " + date() + ".zip", archive, archive.type);
      return "ZIP готов. Распакуйте его в нужную папку." + linksRemaining(result.external);
    }),
    action("Скачать резервную копию", async () => {
      const backups = await api.backups(scope.value === "all");
      const data = backups.length === 1 ? backups[0].bundle : {
        format: "speccraft-all-workspaces", version: 1, workspaces: backups,
      };
      api.download(backupName, JSON.stringify(data), "application/json");
      return "Резервная копия скачана.";
    }),
    element("small", "ZIP и резервные копии могут содержать авторский доступ к общим документам. Храните их у себя."),
  );

  function input(label, configure, consume) {
    const row = element("label", label);
    const picker = element("input");
    picker.type = "file";
    configure(picker);
    picker.onchange = () => {
      const files = Array.from(picker.files);
      picker.value = "";
      if (files.length) void perform(async () => {
        status.textContent = "Читаем файлы…";
        const message = await api.restore(await consume(files));
        await refresh().catch(() => {});
        return message;
      }, picker);
    };
    row.append(picker);
    controls.push(picker);
    return row;
  }

  if (!api.readOnly) {
    const incoming = element("section");
    incoming.append(
      element("h3", "Загрузка"),
      input("Загрузить из папки", (picker) => {
        picker.webkitdirectory = true;
        picker.multiple = true;
      }, (files) => importFolder(files, api.markdown)),
      input("Загрузить резервную копию", (picker) => {
        picker.accept = ".json,application/json";
      }, async ([file]) => JSON.parse(await file.text())),
      element("small", "Выгрузку ZIP сначала распакуйте. Если в ней несколько списков, выберите подпапку нужного списка."),
    );
    panel.insertBefore(incoming, status);

    const reset = element("section", "", "storage-reset");
    reset.append(
      element("h3", "Очистка базы"),
      element("p", "Удаляет из этого браузера все личные списки, корзину, шаблоны и сохранённый доступ автора. Общие документы и уже синхронизированные данные в облаке сохранятся."),
      action("Открыть корзину", async () => api.trash()),
      action("Очистить локальную базу…", async () => api.confirmClear(), "danger"),
    );
    panel.insertBefore(reset, status);
  }
  void refresh().catch((error) => {
    if (isOpen()) summary.textContent = error.message || "Хранилище недоступно.";
  });
}
