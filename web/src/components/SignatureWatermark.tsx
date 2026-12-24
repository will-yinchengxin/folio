export function SignatureWatermark() {
  return (
    <div className="signature-watermark" aria-hidden="true">
      <img
        className="signature-watermark__img signature-watermark__img--light"
        src="/signature-will-yin.png"
        alt=""
        width={924}
        height={288}
        decoding="async"
        draggable={false}
      />
      <img
        className="signature-watermark__img signature-watermark__img--dark"
        src="/signature-will-yin-dark.png"
        alt=""
        width={924}
        height={288}
        decoding="async"
        draggable={false}
      />
    </div>
  )
}
