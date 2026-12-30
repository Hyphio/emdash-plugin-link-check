// The admin page's words. EmDash passes the admin's own language to the route (`routeCtx.ui.locale`); the menu label in
// emdash-plugin.jsonc is static, so it stays English. A new language is one more object of the same shape.
const ago = (at: Date, locale: string) => {
  const min = Math.round((at.getTime() - Date.now()) / 60_000);
  // Under a minute: Intl says "this minute" ("phút này" in Vietnamese), which reads wrong.
  if (min === 0) return locale === "vi" ? "vừa xong" : "just now";
  const f = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  return Math.abs(min) < 60 ? f.format(min, "minute") : Math.abs(min) < 1440 ? f.format(Math.round(min / 60), "hour") : f.format(Math.round(min / 1440), "day");
};

const en = {
  title: "Broken links",
  queued: "Check queued. It starts within 10 minutes; a big site can take hours or days.",
  reading: (entries: number) => `A check is running: read ${entries} ${entries === 1 ? "entry" : "entries"} so far.`,
  trying: "A check is running: trying each link.",
  readFailing: (collection: string) => `The check cannot read "${collection}". It tries again every 10 minutes.`,
  working: "Working links",
  broken: "Broken",
  unsure: "Not sure",
  lastCheck: (at: Date, entries: number) => `Last check ${ago(at, "en")}, ${entries} ${entries === 1 ? "entry" : "entries"}.`,
  noCheckYet: "No check has finished yet. The first one starts within 10 minutes.",
  queuedNote: "A check is queued. It starts within 10 minutes.",
  checkNow: "Check now",
  toFix: "To fix",
  unsureNote: "Not sure (blocked, slow or a private address, open them yourself)",
  link: "Link",
  answer: "Answer",
  foundOn: "Found on",
  comingBack: "Links come back here as the check reaches them.",
  noBroken: "No broken links.",
  nothingToCheck: "Nothing to check.",
  notChecked: "Not checked yet.",
  listCap: (max: number) => `Each list shows its first ${max} links. Fix some and the next check shows more.`,
  scanCap: (max: number) => `Only the first ${max.toLocaleString("en-US")} links are checked.`,
  noAnswer: "no answer",
  status: (code: number) => `${code === 404 || code === 410 ? "page not found" : [401, 403, 429, 999].includes(code) ? "refuses robots" : code >= 500 ? "the other site has an error" : "error"} (${code})`,
  answers: { network: "cannot reach the site", timeout: "too slow to answer", "too-large": "file too big to check", "not-checkable": "private address, not checked", "too-many-redirects": "redirects in a loop", "odd-status": "refuses robots" } as Record<string, string>,
};

const vi: typeof en = {
  title: "Link hỏng",
  queued: "Đã xếp lịch kiểm tra. Sẽ bắt đầu trong 10 phút; site lớn có thể mất vài giờ đến vài ngày.",
  reading: (entries) => `Đang kiểm tra: đã đọc ${entries} bài.`,
  trying: "Đang kiểm tra: đang mở thử từng link.",
  readFailing: (collection) => `Chưa đọc được mục "${collection}". Việc kiểm tra sẽ thử lại sau mỗi 10 phút.`,
  working: "Link tốt",
  broken: "Link hỏng",
  unsure: "Chưa chắc",
  lastCheck: (at, entries) => `Lần kiểm tra gần nhất: ${ago(at, "vi")}, ${entries} bài.`,
  noCheckYet: "Chưa có lần kiểm tra nào xong. Lần đầu bắt đầu trong 10 phút.",
  queuedNote: "Đã xếp lịch kiểm tra. Sẽ bắt đầu trong 10 phút.",
  checkNow: "Kiểm tra ngay",
  toFix: "Cần sửa",
  unsureNote: "Chưa chắc (bị chặn, phản hồi chậm hoặc địa chỉ nội bộ, bạn hãy tự mở thử)",
  link: "Link",
  answer: "Kết quả",
  foundOn: "Nằm ở",
  comingBack: "Link sẽ hiện ở đây khi kiểm tra tới.",
  noBroken: "Không có link hỏng.",
  nothingToCheck: "Không có link nào cần xem.",
  notChecked: "Chưa kiểm tra.",
  listCap: (max) => `Mỗi danh sách hiện ${max} link đầu. Sửa bớt rồi lần kiểm tra sau sẽ hiện thêm.`,
  scanCap: (max) => `Chỉ kiểm tra ${max.toLocaleString("vi-VN")} link đầu tiên.`,
  noAnswer: "không phản hồi",
  status: (code) => `${code === 404 || code === 410 ? "không còn trang này" : [401, 403, 429, 999].includes(code) ? "chặn máy quét" : code >= 500 ? "trang bên kia đang lỗi" : "lỗi"} (${code})`,
  answers: { network: "không kết nối được", timeout: "phản hồi quá chậm", "too-large": "file quá lớn để kiểm tra", "not-checkable": "địa chỉ nội bộ, không kiểm tra", "too-many-redirects": "chuyển hướng lòng vòng", "odd-status": "chặn máy quét" },
};

export type Strings = typeof en;

/** The dictionary for an admin locale ("vi", "vi-VN"...): English for every language not written here. */
export const strings = (locale?: string): Strings => (locale?.split("-")[0]?.toLowerCase() === "vi" ? vi : en);
