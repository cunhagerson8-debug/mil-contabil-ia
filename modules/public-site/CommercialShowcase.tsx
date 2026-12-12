import catalog from "./commercial-catalog.json";

export function commercialWhatsApp(message: string) {
  return "https://wa.me/5511964444343?text=" + encodeURIComponent(message);
}

const currency = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });

export default function CommercialShowcase() {
  const Title = window.location.pathname.replace(/\/$/, "") === "/certificados" ? "h1" : "h2";
  return (
    <section className="border-b border-white/10 bg-[#0b2340] px-4 py-10 sm:px-6 sm:py-14" aria-labelledby="catalog-title">
      <div className="mx-auto max-w-7xl">
        <Title id="catalog-title" className="text-3xl font-black sm:text-4xl">MIL Certificados Digitais</Title>
        <p className="mt-3 max-w-3xl text-slate-200">
          A equipe confirma os documentos, a possibilidade de validação por videoconferência na primeira emissão e a elegibilidade para renovação simplificada conforme as condições da certificadora.
        </p>
        <div className="mt-6 grid gap-4 sm:grid-cols-2">
          {catalog.products.map(product => {
            const isCpf = product.code === "e-cpf";
            const label = isCpf ? "e-CPF" : "e-CNPJ";
            return (
              <article key={product.code} className="rounded-2xl border border-white/15 bg-[#071426] p-5">
                <h3 className="text-xl font-bold">{label}</h3>
                <p className="mt-1 text-sm text-slate-300">{isCpf ? "Para pessoas físicas." : "Para empresas."}</p>
                <p className="mt-3 text-2xl font-black text-amber-200">{currency.format(product.price_cents / 100)}</p>
                <div className="mt-4 flex flex-wrap gap-3">
                  <a className="rounded-xl bg-amber-300 px-4 py-3 font-bold text-[#071426] focus-visible:outline focus-visible:outline-offset-4"
                    aria-label={`Solicitar emissão de ${label} pelo WhatsApp`}
                    href={commercialWhatsApp(`Olá! Tenho interesse na emissão de ${label}.`)}>Emissão pelo WhatsApp</a>
                  <a className="rounded-xl border border-white/30 px-4 py-3 font-bold focus-visible:outline focus-visible:outline-offset-4"
                    aria-label={`Solicitar renovação de ${label} pelo WhatsApp`}
                    href={commercialWhatsApp(`Olá! Tenho interesse na renovação de ${label}.`)}>Renovação</a>
                </div>
              </article>
            );
          })}
        </div>
      </div>
    </section>
  );
}
