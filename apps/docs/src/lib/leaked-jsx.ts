/** Finds a component that reached the Markdown as JSX. Code can contain anything. */
export function findLeakedJsx(markdown: string): string | undefined {
  const prose = markdown
    .replace(/^(`{3,}|~{3,})[^\n]*\n.*?^\1[^\n]*$/gms, '')
    .replace(/(`+).+?\1/gs, '')
  return /<\/?[A-Z][\w.]*/.exec(prose)?.[0].replace(/^<\/?/, '<').concat('>')
}
