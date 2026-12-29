export function SignatureWatermark() {
  return (
    <div className="signature-watermark" aria-hidden="true">
      <img
        className="signature-watermark__img signature-watermark-light"
        src="/signature-will-yin.png"
        alt=""
        width={924}
        height={288}
        loading="eager"
        decoding="async"
        draggable={false}
      />
      <img
        className="signature-watermark__img signature-watermark-dark"
        src="/signature-will-yin-dark.png"
        alt=""
        width={924}
        height={288}
        loading="eager"
        decoding="async"
        draggable={false}
      />
    </div>
  )
}
