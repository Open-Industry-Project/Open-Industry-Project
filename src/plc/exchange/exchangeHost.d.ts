export declare function callExchange<T = Record<string, unknown>>(op: number, text: string, args?: unknown): T
export declare function serializeXml(n: { name: string; attrs: Record<string, string>; children: { name: string; attrs: Record<string, string>; children: never[]; text: string }[] | unknown[]; text: string }): string
