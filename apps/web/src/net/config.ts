// 服务器地址：默认同源；?server= 覆盖（只接受 http/https）。file:// 且没有 ?server= 时不联网、不发任何请求。

/** 返回服务器根地址（不带末尾斜杠）；null = 不尝试联网。 */
export function resolveServerBase(location: { protocol: string; origin: string; search: string }): string | null {
  const override = new URLSearchParams(location.search).get('server');
  if (override !== null && override.trim() !== '') {
    try {
      const url = new URL(override.trim());
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
      // 只取 origin + 路径前缀（去掉查询与片段），末尾不带斜杠。
      return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
    } catch {
      return null;
    }
  }
  if (location.protocol === 'http:' || location.protocol === 'https:') return location.origin;
  return null;
}
