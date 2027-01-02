const keyword = '#b7a4ff'
const called = '#83d6ff'
const literal = '#8be6c3'

/** Code is dark in both themes of the site. `code.css` sets the surface around it. */
export const codeTheme = {
  name: 'Resilience',
  appearance: 'dark',
  style: {
    background: '#141929',
    foreground: '#e4e9fa',
    syntax: {
      comment: '#9aa6c4',
      'comment.doc': '#9aa6c4',
      keyword,
      boolean: keyword,
      constant: keyword,
      'variable.special': keyword,
      function: called,
      'function.method': called,
      constructor: called,
      type: called,
      'type.builtin': called,
      string: literal,
      number: literal,
      'diff.plus': literal,
      'diff.minus': '#ff9ea8',
    },
  },
}
