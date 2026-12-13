import { currentTehranJalali, jalaliToGregorianDay } from '../utils/signedUserDates.js';

// Use the paginated comments API for the one period missing from comment-stats.
// Only the totals are needed, so request one row per filter.
export async function todayCommentStats(listComments, now) {
  const day = jalaliToGregorianDay(currentTehranJalali(now));
  const [total, approved, rejected] = await Promise.all([undefined, 'approved', 'rejected'].map(async status => {
    const response = await listComments({ page: 1, perPage: 1, dateFrom: day, dateTo: day, status });
    const count = response?.pagination?.total;
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('آمار نظرات معتبر نیست.');
    return count;
  }));
  if (approved + rejected > total) throw new Error('آمار نظرات هم‌زمان تغییر کرد.');
  return { total, approved, rejected };
}

// Fetch a consistent, complete selection. Never download a partial workbook on failure.
export async function collectUserRows(fetchPage, filters) {
  const result = [];
  const ids = new Set();
  let total;
  for (let page = 1; ; page++) {
    const response = await fetchPage({ ...filters, page, pageSize: 100 });
    const meta = response?.pagination ?? response?.meta;
    const rows = response?.data;
    const count = Number(meta?.total);
    if (!Array.isArray(rows) || !Number.isSafeInteger(count) || count < 0 ||
        Number(meta?.page ?? meta?.current_page) !== page || (page > 1 && count !== total)) {
      throw new Error('اطلاعات صفحه‌بندی کاربران کامل نیست.');
    }
    total = count;
    for (const user of rows) {
      if (user?.id == null || ids.has(String(user.id))) throw new Error('فهرست کاربران در حال تغییر است.');
      ids.add(String(user.id));
      result.push(user);
    }
    if (result.length === total) return result;
    if (!rows.length || result.length > total || page >= Number(meta.pages ?? meta.last_page)) {
      throw new Error('دریافت فهرست کامل کاربران ممکن نشد.');
    }
  }
}
