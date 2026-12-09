// proxy-from-env 2.x ships no type declarations.
declare module 'proxy-from-env' {
  /** The proxy URL for `url` from the *_PROXY and NO_PROXY env vars, or ''. */
  export function getProxyForUrl(url: string | URL): string;
}
