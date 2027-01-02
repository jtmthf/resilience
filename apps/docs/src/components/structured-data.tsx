export function StructuredData({ data }: { data: readonly object[] }) {
  return data.map((item, index) => (
    <script
      key={index}
      type="application/ld+json"
      // A title could otherwise close the script element.
      dangerouslySetInnerHTML={{ __html: JSON.stringify(item).replaceAll('<', '\\u003c') }}
    />
  ))
}
