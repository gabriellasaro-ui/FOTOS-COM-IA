// Gera o "Pix copia e cola" (BR Code estático, padrão EMV do Banco Central)
const tlv = (id, valor) => id + String(valor.length).padStart(2, '0') + valor;

function crc16(texto) {
  let crc = 0xffff;
  for (const byte of Buffer.from(texto, 'utf8')) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

const limpar = (s, max) =>
  String(s || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9 ]/g, '')
    .toUpperCase()
    .trim()
    .slice(0, max);

export function pixCopiaECola({ chave, nome, cidade, valor, txid = '***' }) {
  const contaPix = tlv('00', 'br.gov.bcb.pix') + tlv('01', String(chave).trim());
  const payload =
    tlv('00', '01') +
    tlv('26', contaPix) +
    tlv('52', '0000') +
    tlv('53', '986') +
    (Number(valor) > 0 ? tlv('54', Number(valor).toFixed(2)) : '') +
    tlv('58', 'BR') +
    tlv('59', limpar(nome, 25) || 'RECEBEDOR') +
    tlv('60', limpar(cidade, 15) || 'SAO PAULO') +
    tlv('62', tlv('05', txid)) +
    '6304';
  return payload + crc16(payload);
}
