UPDATE certificate_sale_products AS product
SET price_cents = approved.cents
FROM (VALUES ('e-cpf', 18000), ('e-cnpj', 24000)) AS approved(code, cents)
WHERE product.code = approved.code;
