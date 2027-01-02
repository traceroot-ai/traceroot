// The package ships no types. Its getProxyForUrl is how the Daytona SDK's HTTP
// client picks a proxy for a URL.
declare module "proxy-from-env" {
  export function getProxyForUrl(url: string | URL): string;
}
