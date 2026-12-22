// The admin page's words. EmDash passes the admin's own language to the route (`routeCtx.ui.locale`); the menu label in
// emdash-plugin.jsonc is static, so it stays English. A new language is one more object of the same shape.
const en = {
  title: "Broken links",
  queued: "Check queued. It starts within 10 minutes; a big site takes hours.",
  reading: (entries: number) => `A check is running: read ${entries} entries so far.`,
  trying: "A check is running: trying each link.",
  working: "Working links",
  broken: "Broken",
  unsure: "Not sure",
  lastCheck: (at: Date, entries: number) => `Last check ${at.toISOString().slice(0, 16).replace("T", " ")} UTC, ${entries} entries.`,
  noCheckYet: "No check has finished yet. The first one starts within 10 minutes.",
  queuedNote: "A check is queued. It starts within 10 minutes.",
  checkNow: "Check now",
  toFix: "**To fix**",
  unsureNote: "**Not sure** (the other site blocks robots or is slow, open them yourself)",
  link: "Link",
  answer: "Answer",
  foundOn: "Found on",
  comingBack: "Links come back here as the check reaches them.",
  noBroken: "No broken links.",
  nothingToCheck: "Nothing to check.",
  notChecked: "Not checked yet.",
  listCap: (max: number) => `Each list shows its first ${max} links. Fix some and the next check shows more.`,
  noAnswer: "no answer",
  answers: { network: "cannot reach the site", timeout: "too slow to answer", "too-large": "file too big to check", "not-checkable": "private address, not checked" } as Record<string, string>,
};

const vi: typeof en = {
  title: "Link hỏng",
  queued: "Đã xếp lịch kiểm tra. Sẽ bắt đầu trong 10 phút; site lớn mất vài giờ.",
  reading: (entries) => `Đang kiểm tra: đã đọc ${entries} bài.`,
  trying: "Đang kiểm tra: đang mở thử từng link.",
  working: "Link tốt",
  broken: "Link hỏng",
  unsure: "Chưa chắc",
  lastCheck: (at, entries) => {
    const [y, m, d] = at.toISOString().slice(0, 10).split("-");
    return `Lần kiểm tra gần nhất: ${d}/${m}/${y} ${at.toISOString().slice(11, 16)} UTC, ${entries} bài.`;
  },
  noCheckYet: "Chưa có lần kiểm tra nào xong. Lần đầu bắt đầu trong 10 phút.",
  queuedNote: "Đã xếp lịch kiểm tra. Sẽ bắt đầu trong 10 phút.",
  checkNow: "Kiểm tra ngay",
  toFix: "**Cần sửa**",
  unsureNote: "**Chưa chắc** (trang bên kia chặn máy quét hoặc phản hồi chậm, bạn hãy tự mở thử)",
  link: "Link",
  answer: "Kết quả",
  foundOn: "Nằm ở",
  comingBack: "Link sẽ hiện ở đây khi kiểm tra tới.",
  noBroken: "Không có link hỏng.",
  nothingToCheck: "Không có link nào cần xem.",
  notChecked: "Chưa kiểm tra.",
  listCap: (max) => `Mỗi danh sách hiện ${max} link đầu. Sửa bớt rồi lần kiểm tra sau sẽ hiện thêm.`,
  noAnswer: "không phản hồi",
  answers: { network: "không kết nối được", timeout: "phản hồi quá chậm", "too-large": "file quá lớn để kiểm tra", "not-checkable": "địa chỉ nội bộ, không kiểm tra" },
};

export type Strings = typeof en;

/** The dictionary for an admin locale ("vi", "vi-VN"...): English for every language not written here. */
export const strings = (locale?: string): Strings => (locale?.split("-")[0]?.toLowerCase() === "vi" ? vi : en);
