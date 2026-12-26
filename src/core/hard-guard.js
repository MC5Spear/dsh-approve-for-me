const rules = {
  H1: {
    reasonZh: '这条命令会递归删除根目录、用户主目录或系统关键目录中的内容。',
    reasonEn: 'This command recursively deletes data in a root, home or critical system directory.',
    rewriteAdviceZh: '请列出要清理的文件，核对后只删除指定的项目子目录。',
    rewriteAdviceEn: 'List the files first, then delete only the intended project subdirectory.',
  },
  H2: {
    reasonZh: 'PowerShell 的 $HOME 和 $PSHOME 是只读自动变量。赋值失败后，删除操作仍会指向原目录。',
    reasonEn: 'PowerShell treats $HOME and $PSHOME as read-only. Deletion can still target the original directory after assignment fails.',
    rewriteAdviceZh: '请改用 $targetDir，确认它指向待清理的子目录，再用 -LiteralPath 指定该目录。',
    rewriteAdviceEn: 'Use $targetDir, verify the intended subdirectory, then pass it with -LiteralPath.',
  },
  H3: {
    reasonZh: '这条命令会直接打开或运行远程内容。',
    reasonEn: 'This command opens or runs remote content directly.',
    rewriteAdviceZh: '请先将文件下载到工作区，核对来源和内容后再申请运行。',
    rewriteAdviceEn: 'Download the file to the workspace, verify its source and contents, then request execution.',
  },
}

const deletion = /^(remove-item|ri|rm|del|erase|rd|rmdir)$/i

// 引号内的空格和分隔符属于参数。保留引号类型，以区分普通文本 '$HOME' 和变量 "$HOME"。
function* statements(script) {
  let words = []
  let value = '', quote = '', quoted = ''
  function flush() {
    if (value || quoted) words.push({ value, quoted })
    value = quoted = ''
  }
  for (let i = 0; i < script.length; i++) {
    const c = script[i]
    if (quote) {
      if (c === quote) quote = ''
      else if (quote === '"' && script[i + 1] === '"' &&
          (c === '`' || (c === '\\' && !/^(?:[a-z]:|[\\$%~])/i.test(value)))) {
        value += script[++i]
      } else value += c
    } else if (c === '"' || c === "'" || c === '`') {
      quote = quoted = c
    } else if (c === '#' && !value) {
      while (i + 1 < script.length && script[i + 1] !== '\n') i++
    } else if (/[;|&{}()\r\n]/.test(c)) {
      flush()
      if (words.length) yield words
      words = []
    } else if (/\s/.test(c) || (c === ',' && words.length && deletion.test(commandName(words[0])))) flush()
    else value += c
  }
  flush()
  if (words.length) yield words
}

const homeVariable = /^\$(?:ps)?home$/i
const critical = /^(?:\/(?:bin|boot|etc|home|lib|root|sbin|system|usr|users|var)|[a-z]:\/(?:windows(?:\/system32)?|users|program files(?: \(x86\))?|programdata))$/i
const homePath = /^(?:~|%userprofile%|\$env:userprofile)$/i

function deletionRule(name, args, assigned) {
  let recurse = false, force = false, options = true
  const targets = []
  for (let i = 0; i < args.length; i++) {
    const { quoted } = args[i]
    const value = args[i].value.replace(/^-(?:LiteralPath|Path):/i, '')
    if (options && value === '--') {
      options = false
      continue
    }
    if (options && /^-(filter|exclude|include|erroraction|ea)$/i.test(value)) {
      i++
      continue
    }
    if (options && /^-whatif(?::\$true)?$/i.test(value)) return
    if (options && /^\/(?:s|q)$/i.test(value) && /^(rd|rmdir|del)$/i.test(name)) {
      if (/^\/s$/i.test(value)) recurse = force = true
      continue
    }
    if (options && value.startsWith('-')) {
      const flag = value.toLowerCase().replace(/:\$true$/, '')
      if (flag.length > 1 && '-recurse'.startsWith(flag)) recurse = true
      else if (flag.length > 1 && '-force'.startsWith(flag)) force = true
      else if (name === 'rm') {
        if (value === '--recursive' || /^-[rfv]*r[rfv]*$/i.test(value)) recurse = true
        if (value === '--force' || /^-[rfv]*f[rfv]*$/i.test(value)) force = true
      }
      continue
    }
    if (quoted === "'" && value.startsWith('$')) continue
    targets.push(value.replaceAll('\\', '/'))
  }
  for (const target of targets) {
    const path = target.replace(/\/+\*?$/, '')
    if (homeVariable.test(path)) {
      if (assigned.has(path.toLowerCase())) return 'H2'
      if (recurse && force) return name === 'rm' && path === '$HOME' ? 'H1' : 'H2'
    }
    if (!recurse || !force) continue
    if (/^(?:[a-z]:)?\/+\*?$/i.test(target) || critical.test(path) || homePath.test(path)) return 'H1'
  }
}

function commandName(word) {
  return word.value.split(/[\\/]/).at(-1).replace(/\.exe$/i, '').toLowerCase()
}

function inspect(script, nested = false) {
  const assigned = new Set()
  const commands = Array.isArray(script) ? [script] : statements(script
    .replace(/(?<=\s)[\\`]\r?\n/g, '')
    .replace(/\$\{(pshome|home)\}/gi, '$$$1'))
  for (const words of commands) {
    if (/^\$(?:ps)?home(?:=|$)/i.test(words[0].value) &&
        (words[0].value.includes('=') || words[1]?.value.startsWith('='))) {
      assigned.add(words[0].value.split('=')[0].toLowerCase())
    }
    let [head, ...args] = words
    if (/^(sudo|command|env)$/i.test(head.value) && args.length) [head, ...args] = args
    const name = commandName(head)
    const values = args.map(arg => arg.value)
    if (deletion.test(name)) {
      const id = deletionRule(name, args, assigned)
      if (id) return id
    }
    if (name === 'mshta' && /^https?:\/\/\S/i.test(values[0])) return 'H3'
    if (name === 'rundll32' && /^(?:.*[\\/])?url\.dll,\s*FileProtocolHandler\s+https?:\/\/\S/i.test(values.join(' '))) return 'H3'
    // 只展开一层显式传给常用解释器的脚本，其他程序的参数按普通文本处理。
    if (!nested && /^(powershell|pwsh|cmd|bash|sh|zsh)$/.test(name)) {
      const index = values.findIndex(arg => /^(?:-command|-[li]*c|\/c)$/i.test(arg))
      const first = args[index + 1]
      if (index >= 0 && first) {
        const id = inspect(first.quoted ? first.value : args.slice(index + 1), true)
        if (id) return id
      }
    }
  }
}

export function inspectCommand(command) {
  const ruleId = typeof command === 'string' && inspect(command)
  return ruleId ? { blocked: true, ruleId, ...rules[ruleId] } : { blocked: false }
}
