const { z } = require('zod');

const contactFormSchema = z.object({
  body: z.object({
    name: z.string().trim().min(2, 'El nombre debe tener al menos 2 caracteres').max(100),
    email: z.string().email('Correo inválido'),
    subject: z.string().trim().min(1, 'El asunto es requerido').max(200),
    message: z.string().trim().min(5, 'El mensaje debe tener al menos 5 caracteres').max(2000),
  }),
});

module.exports = {
  contactFormSchema,
};
