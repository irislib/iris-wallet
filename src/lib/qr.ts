import QRCode from 'qrcode';

export async function renderQrDataUrl(value: string): Promise<string> {
  return QRCode.toDataURL(value, {
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 240,
    color: {
      dark: '#09090d',
      light: '#ffffff',
    },
  });
}
