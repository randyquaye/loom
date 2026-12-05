import type { ChangeEntry } from '../../../shared/ipc-contract'

export interface ChangeNode {
  name: string
  path: string
  entry?: ChangeEntry
  children?: ChangeNode[]
}

export function groupChanges(entries: ChangeEntry[]): ChangeNode[] {
  const root: ChangeNode[] = []
  for (const entry of entries) {
    const parts = entry.path.split('/')
    let children = root
    for (let index = 0; index < parts.length - 1; index++) {
      const path = parts.slice(0, index + 1).join('/')
      let folder = children.find((node) => node.path === path && node.children)
      if (!folder) {
        folder = { name: parts[index]!, path, children: [] }
        children.push(folder)
      }
      children = folder.children!
    }
    children.push({ name: parts.at(-1)!, path: entry.path, entry })
  }
  function compress(nodes: ChangeNode[]): ChangeNode[] {
    return nodes.map((node) => {
      while (node.children?.length === 1 && node.children[0]!.children) {
        const child = node.children[0]!
        node = { ...child, name: `${node.name}/${child.name}` }
      }
      if (node.children) node.children = compress(node.children)
      return node
    })
  }
  return compress(root)
}
