export const PAGE_SIZE = 100;

export async function readAll(request, route) {
  const items = [];
  let page = [];
  do {
    const number = items.length / PAGE_SIZE + 1;
    const response = await request(`${route}?per_page=${PAGE_SIZE}&page=${number}`);
    page = await response.json();
    items.push(...page);
  } while (page.length === PAGE_SIZE);
  return items;
}
