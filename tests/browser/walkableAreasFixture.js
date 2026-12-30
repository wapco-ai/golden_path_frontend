// These tests exercise unrelated UI while walking on a route with doors.
// Supply current public ground for the starting floor. No door is granted.
export async function mockWalkableStartGeometry(page) {
  await page.route('**/api/v1/routing/walkable-areas?*', route => {
    const query = new URL(route.request().url()).searchParams;
    return route.fulfill({ json: {
      floor: Number(query.get('floor')), gender: query.get('gender'), snapshot: query.get('snapshot'),
      areas: [{ type: 'Polygon', coordinates: [[
        [59.60, 36.27], [59.63, 36.27], [59.63, 36.30], [59.60, 36.30], [59.60, 36.27]
      ]] }]
    } });
  });
}
