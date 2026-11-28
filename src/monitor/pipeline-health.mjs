import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';

// GAS 停止判定: 平日稼働日ベースで2日以上届いていなければ停止疑い
// （暦日差ではなく稼働日差を使う理由: 金曜→月曜は土日を挟んで暦3日だが議事録は週末に作られないため正常）
const SOURCE_STALE_WEEKDAYS = 2;
const SCAN_DAYS = 14;              // meeting-sort の走査窓と揃える
const OTHER_REVIEW_DAYS = 7;
const EXTRACT_RUN_HOUR = 9;        // extract は平日 9:15/9:20 起動 → 9:40 の監視時点で当日分があるはず

const DAY_MS = 24 * 60 * 60 * 1000;

/** JST の YYYY-MM-DD 文字列を返す */
function ymdJST(date) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(date);
}

/** JST での曜日 (0=日 .. 6=土) */
function weekdayJST(date) {
  const s = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Tokyo', weekday: 'short' }).format(date);
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(s);
}

/**
 * 直近の「cron が走っているべき平日」の日付（YYYY-MM-DD, JST）。
 * 平日に呼ばれたら当日、土日に呼ばれたら直前の金曜。
 */
export function lastExpectedRunDate(now) {
  let d = new Date(now.getTime());
  while (weekdayJST(d) === 0 || weekdayJST(d) === 6) d = new Date(d.getTime() - DAY_MS);
  return ymdJST(d);
}

export function evaluatePipelineHealth(snapshot, now) {
  const issues = [];

  // 1. GAS 出力の鮮度（平日稼働日差で判定: 土日をまたいでも誤検知しない）
  if (!snapshot.latestSourceDate) {
    issues.push('⚠️ *GAS 出力なし*: 20_生成済み/ に日付ディレクトリが見つからない');
  } else {
    const latestMs = new Date(`${snapshot.latestSourceDate}T00:00:00+09:00`).getTime();
    // 最新ソース日の翌日から今日まで、平日を数える
    // 祝日・年末年始は考慮しない（GW・正月明けに誤検知しうるが、誤検知は安全側なので許容）
    let staleDays = 0;
    for (let ms = latestMs + DAY_MS; ms <= now.getTime(); ms += DAY_MS) {
      const wd = weekdayJST(new Date(ms));
      if (wd !== 0 && wd !== 6) staleDays++;
    }
    if (staleDays >= SOURCE_STALE_WEEKDAYS) {
      const calendarDays = Math.floor((now.getTime() - latestMs) / DAY_MS);
      issues.push(`⚠️ *GAS 停止疑い*: 議事録ソースの最新が ${snapshot.latestSourceDate}（稼働日${staleDays}日・暦${calendarDays}日前）。GAS の push が止まっていないか確認`);
    }
  }

  // 2. 未振り分け
  if (snapshot.unsortedFiles.length > 0) {
    const shown = snapshot.unsortedFiles.slice(0, 10).map(f => `  • ${f.date} ${f.name}`).join('\n');
    const more = snapshot.unsortedFiles.length > 10 ? `\n  …他 ${snapshot.unsortedFiles.length - 10} 件` : '';
    issues.push(`⚠️ *未振り分け ${snapshot.unsortedFiles.length} 件*（meeting-sort 停止/ルール漏れ/SSOT未ヒット保留のいずれか）:\n${shown}${more}`);
  }

  // 3. extract 出力の鮮度
  const expected = lastExpectedRunDate(now);
  const expectedStartMs = new Date(`${expected}T0${EXTRACT_RUN_HOUR}:00:00+09:00`).getTime();
  for (const t of snapshot.extractTargets) {
    if (t.mtimeMs == null) {
      issues.push(`⚠️ *extract 出力なし*: ${t.label} が存在しない`);
    } else if (t.mtimeMs < expectedStartMs) {
      issues.push(`⚠️ *extract 停止疑い*: ${t.label} の最終更新が ${ymdJST(new Date(t.mtimeMs))}（期待: ${expected} 9時台の cron 後）`);
    }
  }

  return { issues, review: [...snapshot.otherRecentFiles] };
}

export function formatReport({ issues, review }) {
  const lines = ['🩺 *議事録パイプライン健診*（pipeline-health）'];
  if (issues.length > 0) {
    lines.push('', ...issues);
  } else {
    lines.push('', '✅ 異常なし');
  }
  if (review.length > 0) {
    lines.push('', `📋 *その他/ への新規流入（直近${OTHER_REVIEW_DAYS}日・振り分けルール追加の検討対象）*:`,
      ...review.slice(0, 15).map(n => `  • ${n}`));
    if (review.length > 15) lines.push(`  …他 ${review.length - 15} 件`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 以下、fs アクセス（テストは純粋関数側のみを対象とする）
// ---------------------------------------------------------------------------

/** origin/main を fetch する（ベストエフォート。オフライン等の失敗時は既存のローカル参照のまま続行）。 */
function fetchOriginMain(root) {
  try {
    execFileSync('git', ['fetch', 'origin', 'main', '--quiet'], { cwd: root, stdio: 'pipe' });
  } catch {
    // fetch 失敗時も既存の origin/main ref でベストエフォート判定を続ける
  }
}

/** origin/main 上で pathspec に触れた最新コミットの時刻(ms)。無ければ null。 */
function gitRemoteMtimeMs(root, pathspec) {
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%ct', 'origin/main', '--', pathspec], { cwd: root, stdio: 'pipe' })
      .toString()
      .trim();
    return out ? Number(out) * 1000 : null;
  } catch {
    return null;
  }
}

function collectMdBasenames(root, out = new Set()) {
  if (!fs.existsSync(root)) return out;
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    const p = path.join(root, e.name);
    if (e.isDirectory()) collectMdBasenames(p, out);
    else if (e.name.endsWith('.md')) out.add(e.name);
  }
  return out;
}

export function collectSnapshot(config, now = new Date(), { fetchRemote = true } = {}) {
  const { assistantRoot } = config;
  const sourceRoot = path.resolve(assistantRoot, config.sourceDir);

  // 1. ソースの最新日付と直近 SCAN_DAYS 日のファイル
  let latestSourceDate = null;
  const sourceFiles = [];
  const todayYmd = ymdJST(now);
  for (let i = 0; i < SCAN_DAYS; i++) {
    const d = new Date(now.getTime() - i * DAY_MS);
    const ymd = ymdJST(d);
    const yymmdd = ymd.slice(2).replaceAll('-', '');
    const dir = path.join(sourceRoot, yymmdd.slice(0, 4), yymmdd);
    if (!fs.existsSync(dir)) continue;
    if (!latestSourceDate) latestSourceDate = ymd; // i 昇順なので最初のヒットが最新
    for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.md'))) {
      sourceFiles.push({ date: ymd, name: f });
    }
  }

  // 2. 振り分け先の全 basename
  const sorted = new Set();
  for (const dir of config.sortedDirs) collectMdBasenames(path.resolve(assistantRoot, dir), sorted);

  const unsortedFiles = sourceFiles.filter(f =>
    f.date !== todayYmd &&              // 当日分は当日 9:00 の sort 前後で揺れるため対象外
    !(config.excludedNameIncludes ?? []).some(text => f.name.includes(text)) &&    // SKILL.md の明示的な除外対象
    !sorted.has(f.name)
  );

  // 3. extract 出力の鮮度（origin/main への push 時刻。ローカル clone の pull 有無に依存させない）
  // プロジェクト軸は decisions.md ではなく run_log.md（実行ハートビート）を見る。
  // decisions.md はコンテンツ更新が無い静かな週に正常実行でも動かず誤検知するため、
  // cloud routine 側が毎実行必ず append する run_log.md を監視対象にする（2026-07-10 変更）。
  if (fetchRemote) fetchOriginMain(assistantRoot);
  const extractTargets = config.extractTargets.map(target => ({
    label: target.label, mtimeMs: gitRemoteMtimeMs(assistantRoot, target.pathspec),
  }));

  // 4. その他/ への直近流入
  // 判定はファイル名の yymmdd_ プレフィクス（会議日）基準。
  // mtime 基準だとバックフィルや git 操作で古いファイルまで「新規流入」に載るため。
  const otherRecentFiles = [];
  const otherRoot = path.resolve(assistantRoot, config.otherDir);
  if (fs.existsSync(otherRoot)) {
    for (const month of fs.readdirSync(otherRoot)) {
      const monthDir = path.join(otherRoot, month);
      if (!fs.statSync(monthDir).isDirectory()) continue;
      for (const f of fs.readdirSync(monthDir).filter(n => n.endsWith('.md'))) {
        const day = f.slice(0, 6); // yymmdd（その他/ の命名は全て yymmdd_HHMM_ 始まり）
        if (!/^\d{6}$/.test(day)) continue; // 日付として解釈できないファイルは除外
        const fileDate = new Date(`20${day.slice(0, 2)}-${day.slice(2, 4)}-${day.slice(4, 6)}T00:00:00+09:00`);
        if (!isNaN(fileDate) && now.getTime() - fileDate.getTime() < OTHER_REVIEW_DAYS * DAY_MS) {
          otherRecentFiles.push(f);
        }
      }
    }
  }

  return { latestSourceDate, unsortedFiles, extractTargets, otherRecentFiles: otherRecentFiles.sort() };
}
