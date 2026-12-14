const express = require('express');
const { validate } = require('../../middlewares/validate');
const { catchAsync } = require('../../middlewares/catch-async');
const { contactFormSchema } = require('./contact-form.schema');
const { sendContact } = require('./contact-form.controller');

const router = express.Router();

router.post('/', validate(contactFormSchema), catchAsync(sendContact));

module.exports = router;
