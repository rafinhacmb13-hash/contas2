// =====================================================================
//  LEITURA DE EXTRATOS E FATURAS (PDF, OFX e CSV)
//  Devolve uma lista de { data: "AAAA-MM-DD", descricao, valor, importId }
//  valor negativo = saída / compra, positivo = entrada / crédito.
// =====================================================================

const PDFJS = "https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/build";

export async function lerExtrato(arquivo, { faturaMes = "", senha = "" } = {}) {
  if (!arquivo) throw new Error("Escolha um arquivo.");
  const nome = (arquivo.name || "").toLowerCase();
  let lista;
  if (nome.endsWith(".pdf") || arquivo.type === "application/pdf") {
    lista = await lerPDF(arquivo, { faturaMes, senha });
  } else {
    const texto = await lerTexto(arquivo);
    lista = /<OFX>|<STMTTRN>/i.test(texto) ? lerOFX(texto) : lerCSV(texto, faturaMes);
  }
  if (!lista.length) throw new Error("Não encontrei movimentações nesse arquivo. Confira se é a fatura ou o extrato (PDF, OFX ou CSV).");
  return lista;
}

// Bancos brasileiros às vezes salvam em ISO-8859-1; tenta UTF-8 e cai para Windows-1252
async function lerTexto(arquivo) {
  const bytes = await arquivo.arrayBuffer();
  const utf8 = new TextDecoder("utf-8").decode(bytes);
  return utf8.includes("\uFFFD") ? new TextDecoder("windows-1252").decode(bytes) : utf8;
}

function limparDescricao(s) {
  return String(s || "").replace(/\s+/g, " ").trim().slice(0, 90) || "Sem descrição";
}

function idSimples(...partes) {
  let h = 0;
  const s = partes.join("|");
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return "h" + (h >>> 0).toString(36);
}

// Linhas idênticas no mesmo dia ganham um contador, para não virarem uma só
function comIds(lista, prefixo = "") {
  const vistas = {};
  return lista.map((x) => {
    const chave = `${prefixo}|${x.data}|${x.valor}|${x.descricao}`;
    vistas[chave] = (vistas[chave] || 0) + 1;
    return { ...x, importId: x.importId || idSimples(chave, vistas[chave]) };
  });
}

// ---------------- Parcelas ("PARC 03/10", "3/10", "Parcela 3 de 10") ----------------
const PADROES_PARCELA = [
  /\s*[-–]?\s*parc(?:ela)?\.?\s*(\d{1,2})\s*(?:\/|de)\s*(\d{1,2})\s*$/i,
  /\s*\((\d{1,2})\s*\/\s*(\d{1,2})\)\s*$/,
  /\s+(\d{1,2})\s*\/\s*(\d{1,2})\s*$/
];
export function detectarParcela(descricao) {
  const d = String(descricao || "");
  for (const re of PADROES_PARCELA) {
    const m = d.match(re);
    if (!m) continue;
    const k = Number(m[1]), n = Number(m[2]);
    if (k >= 1 && n >= 2 && k <= n && n <= 72) return { base: d.slice(0, m.index).trim() || d, k, n };
  }
  return null;
}

// ---------------- Datas e valores ----------------
const MESES = { jan: 1, fev: 2, mar: 3, abr: 4, mai: 5, jun: 6, jul: 7, ago: 8, set: 9, out: 10, nov: 11, dez: 12 };

// Data sem ano (dd/mm) ganha o ano da fatura; se o mês for depois do mês da fatura, é do ano anterior
function completarAno(dia, mes, faturaMes) {
  const hoje = new Date();
  let [fy, fm] = faturaMes ? faturaMes.split("-").map(Number) : [hoje.getFullYear(), hoje.getMonth() + 1];
  const ano = mes > fm ? fy - 1 : fy;
  return `${ano}-${String(mes).padStart(2, "0")}-${String(dia).padStart(2, "0")}`;
}

function numeroBR(s) {
  let t = String(s || "").replace(/R\$|\s/g, "");
  let negativo = false;
  if (/^\(.*\)$/.test(t)) { negativo = true; t = t.slice(1, -1); }
  if (/[dD]$/.test(t)) { negativo = true; t = t.slice(0, -1); }
  if (/[cC]$/.test(t)) t = t.slice(0, -1);
  if (t.endsWith("-")) { negativo = true; t = t.slice(0, -1); }
  if (t.startsWith("-")) { negativo = !negativo; t = t.slice(1); }
  if (t.includes(",") && t.includes(".")) t = t.lastIndexOf(",") > t.lastIndexOf(".") ? t.replace(/\./g, "").replace(",", ".") : t.replace(/,/g, "");
  else if (t.includes(",")) t = t.replace(",", ".");
  const v = parseFloat(t);
  return Number.isFinite(v) ? (negativo ? -Math.abs(v) : v) : NaN;
}

function dataParaISO(s, faturaMes) {
  const t = String(s || "").trim();
  let m = t.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/);
  if (m) {
    const ano = m[3].length === 2 ? "20" + m[3] : m[3];
    return `${ano}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  }
  m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = t.match(/^(\d{1,2})[/.-](\d{1,2})$/);
  if (m) return completarAno(Number(m[1]), Number(m[2]), faturaMes);
  return "";
}

// ---------------- OFX ----------------
function lerOFX(texto) {
  const tag = (bloco, nome) => {
    const m = bloco.match(new RegExp(`<${nome}>([^<\\r\\n]*)`, "i"));
    return m ? m[1].trim() : "";
  };
  const conta = tag(texto, "ACCTID");
  const blocos = texto.match(/<STMTTRN>[\s\S]*?(?=<\/STMTTRN>|<STMTTRN>|<\/BANKTRANLIST>)/gi) || [];
  return blocos.map((b) => {
    const dt = tag(b, "DTPOSTED");
    const data = dt.length >= 8 ? `${dt.slice(0, 4)}-${dt.slice(4, 6)}-${dt.slice(6, 8)}` : "";
    const valor = parseFloat(tag(b, "TRNAMT").replace(",", "."));
    const memo = tag(b, "MEMO"), nome = tag(b, "NAME");
    const descricao = limparDescricao(memo && nome && !memo.includes(nome) ? `${nome} ${memo}` : memo || nome);
    const fitid = tag(b, "FITID");
    return { data, valor, descricao, importId: fitid ? `ofx-${conta}-${fitid}` : idSimples(data, valor, descricao) };
  }).filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x.data) && Number.isFinite(x.valor) && x.valor !== 0);
}

// ---------------- CSV ----------------
function separarLinha(linha, sep) {
  const campos = [];
  let atual = "", aspas = false;
  for (let i = 0; i < linha.length; i++) {
    const c = linha[i];
    if (c === '"') { if (aspas && linha[i + 1] === '"') { atual += '"'; i++; } else aspas = !aspas; }
    else if (c === sep && !aspas) { campos.push(atual.trim()); atual = ""; }
    else atual += c;
  }
  campos.push(atual.trim());
  return campos;
}

function lerCSV(texto, faturaMes) {
  const linhas = texto.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim());
  if (!linhas.length) return [];
  const contar = (c) => (linhas[0].match(new RegExp(c === "\t" ? "\t" : "\\" + c, "g")) || []).length;
  const sep = [";", ",", "\t"].sort((a, b) => contar(b) - contar(a))[0];

  const cab = separarLinha(linhas[0], sep).map((c) => c.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, ""));
  const achar = (...nomes) => cab.findIndex((c) => nomes.some((n) => c.includes(n)));
  let iData = achar("data", "date");
  let iDesc = achar("descri", "historico", "lancamento", "estabelecimento", "title", "memo");
  let iValor = achar("valor", "amount", "quantia");
  const temCabecalho = iData >= 0 && iValor >= 0;
  if (!temCabecalho) { iData = 0; iDesc = 1; iValor = cab.length - 1; }
  if (iDesc < 0) iDesc = [0, 1, 2].find((i) => i !== iData && i !== iValor) ?? 1;

  // Faturas de cartão em CSV (ex.: Nubank) trazem as compras como valor positivo
  const ehFaturaCartao = cab.some((c) => c.includes("title")) || (cab.includes("amount") && cab.includes("category"));

  const lista = linhas.slice(temCabecalho ? 1 : 0).map((linha) => {
    const c = separarLinha(linha, sep);
    const data = dataParaISO(c[iData], faturaMes);
    let valor = numeroBR(c[iValor]);
    if (ehFaturaCartao) valor = -valor;
    return { data, valor, descricao: limparDescricao(c[iDesc]) };
  }).filter((x) => x.data && Number.isFinite(x.valor) && x.valor !== 0);
  return comIds(lista, faturaMes);
}

// ---------------- PDF ----------------
async function lerPDF(arquivo, { faturaMes, senha }) {
  let pdfjs;
  try {
    pdfjs = await import(`${PDFJS}/pdf.min.mjs`);
    pdfjs.GlobalWorkerOptions.workerSrc = `${PDFJS}/pdf.worker.min.mjs`;
  } catch {
    throw new Error("Não consegui carregar o leitor de PDF. Confira a internet e tente de novo.");
  }
  const dados = new Uint8Array(await arquivo.arrayBuffer());
  let doc;
  try {
    doc = await pdfjs.getDocument({ data: dados, password: senha || undefined }).promise;
  } catch (e) {
    if (e?.name === "PasswordException") {
      throw Object.assign(new Error(senha ? "A senha do PDF não confere. Confira e tente de novo." : "Este PDF tem senha. Digite a senha no campo \"Senha do PDF\" (muitos bancos usam os primeiros números do CPF) e tente de novo."), { code: "pdf-senha" });
    }
    throw new Error("Não consegui abrir esse PDF.");
  }

  const linhas = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const pagina = await doc.getPage(p);
    const largura = pagina.getViewport({ scale: 1 }).width;
    const conteudo = await pagina.getTextContent();
    const itens = conteudo.items
      .filter((i) => i.str && i.str.trim())
      .map((i) => ({ s: i.str, x: i.transform[4], y: i.transform[5] }));
    // algumas faturas (ex.: Itaú) têm duas colunas de lançamentos
    const ehData = (s) => /^\d{1,2}\/\d{1,2}(\/\d{2,4})?\b/.test(s.trim()) || /^\d{1,2}\s+(jan|fev|mar|abr|mai|jun|jul|ago|set|out|nov|dez)\b/i.test(s.trim());
    const meio = largura / 2;
    const datasEsq = itens.filter((i) => ehData(i.s) && i.x < meio - 40).length;
    const datasDir = itens.filter((i) => ehData(i.s) && i.x >= meio - 20 && i.x < largura * 0.85).length;
    const colunas = datasEsq >= 2 && datasDir >= 2 ? [itens.filter((i) => i.x < meio - 10), itens.filter((i) => i.x >= meio - 10)] : [itens];
    colunas.forEach((col) => linhas.push(...agruparLinhas(col)));
  }
  return comIds(interpretarLinhas(linhas, faturaMes), "pdf-" + faturaMes);
}

function agruparLinhas(itens) {
  const ordenados = [...itens].sort((a, b) => b.y - a.y || a.x - b.x);
  const grupos = [];
  for (const it of ordenados) {
    const g = grupos.find((x) => Math.abs(x.y - it.y) <= 3);
    if (g) g.itens.push(it); else grupos.push({ y: it.y, itens: [it] });
  }
  return grupos.map((g) => g.itens.sort((a, b) => a.x - b.x).map((i) => i.s).join(" ").replace(/\s+/g, " ").trim());
}

const RE_VALOR = /(-\s*)?(?:R\$\s*)?(-?\s*\d{1,3}(?:\.\d{3})*,\d{2})(\s*-)?\s*$/;
const NAO_E_COMPRA = /^(total|subtotal|saldo|limite|pagamento m[ií]nimo|valor m[ií]nimo|vencimento|fatura anterior|encargos? para|taxa de juros|cet|juros do rotativo)/i;

function interpretarLinhas(linhas, faturaMes) {
  const lista = [];
  for (const bruta of linhas) {
    const linha = bruta.replace(/\s+/g, " ").trim();
    let data = "", resto = "";
    let m = linha.match(/^(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)\s+(.+)$/);
    if (m) { data = dataParaISO(m[1], faturaMes); resto = m[2]; }
    else {
      m = linha.match(/^(\d{1,2})\s+(jan|fev|mar|abr|mai|jun|jul|ago|set|out|nov|dez)[a-z]*\.?\s+(.+)$/i);
      if (m) { data = completarAno(Number(m[1]), MESES[m[2].toLowerCase()], faturaMes); resto = m[3]; }
    }
    if (!data || !resto) continue;
    const v = resto.match(RE_VALOR);
    if (!v) continue;
    const descricao = limparDescricao(resto.slice(0, v.index).replace(/\s*R\$\s*$/, ""));
    if (!descricao || NAO_E_COMPRA.test(descricao)) continue;
    let valor = numeroBR(v[2]);
    if (v[1] || v[3]) valor = -Math.abs(valor);
    if (!Number.isFinite(valor) || valor === 0) continue;
    // na fatura em PDF a compra aparece positiva; aqui compra = negativo
    lista.push({ data, descricao, valor: -valor });
  }
  return lista;
}

export const _teste = { lerOFX, lerCSV, numeroBR, dataParaISO, interpretarLinhas, detectarParcela, agruparLinhas };
