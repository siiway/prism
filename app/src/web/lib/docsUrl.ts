/** A page of the documentation site, in the UI's language where it has one
 *  (Chinese; English otherwise). `page` is its path, e.g. "saml". */
export function docsUrl(language: string, page: string): string {
  const locale = language.startsWith("zh") ? "zh-CN" : "en-US";
  return `https://docs.siiway.org/${locale}/prism/${page}`;
}
