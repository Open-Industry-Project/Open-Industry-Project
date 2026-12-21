// Thin XML reader wrapper over the Rust parser in engine/model-import/src/xml.rs.
// Shared by PLCopen XML import (plc/exchange/importXml.ts) and URDF/COLLADA import.

import { rustParseXml } from './geometry/modelImportKernel'

export interface XmlNode {
  /** local name, any namespace prefix stripped: `<tc6:pou>` and `<pou>` are the same element */
  name: string
  /** the namespace prefix as written (`xacro` for `<xacro:if>`), absent without one */
  prefix?: string
  attrs: Record<string, string>
  children: XmlNode[]
  /** character data directly inside this element, entities decoded */
  text: string
}

/** Parse a document into its root element. Throws on malformed input, each message starting with `what`. */
export function parseXml(src: string, what = 'XML'): XmlNode {
  return rustParseXml(src, what) as XmlNode
}

/** The child elements of `n` named `name`. */
export const xmlKids = (n: XmlNode | undefined, name: string): XmlNode[] => (n?.children ?? []).filter((c) => c.name === name)

/** The first child element of `n` named `name`. */
export const xmlKid = (n: XmlNode | undefined, name: string): XmlNode | undefined => xmlKids(n, name)[0]
