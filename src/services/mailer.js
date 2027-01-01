const nodemailer = require('nodemailer');

const devOutbox = [];
let cachedEtherealAccount = null;

function isEmailConfigured() {
  return Boolean(
    (process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD) ||
    (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS)
  );
}

function getTransporter() {
  if (process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD) {
    return nodemailer.createTransport({
      service: 'gmail',
      auth: {
        user: process.env.GMAIL_USER.trim(),
        pass: process.env.GMAIL_APP_PASSWORD.replace(/\s+/g, ''),
      },
    });
  }
  if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
    return nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: process.env.SMTP_SECURE === 'true',
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    });
  }
  return null;
}

async function sendOtpEmail({ to, subject, otp, purposeLabel }) {
  const html = `
    <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px;border:1px solid #dcfce7;border-radius:12px;">
      <h2 style="color:#15803d;margin-bottom:8px;">AKS MiniMart Security Verification</h2>
      <p style="color:#334155;">Use the one-time verification code below for <strong>${purposeLabel}</strong>:</p>
      <div style="font-size:28px;font-weight:800;letter-spacing:6px;background:#f0fdf4;color:#14532d;padding:14px 20px;text-align:center;border-radius:8px;margin:16px 0;">
        ${otp}
      </div>
      <p style="color:#64748b;font-size:13px;">This code expires in 10 minutes. Never share it with anyone.</p>
    </div>
  `;

  const transporter = getTransporter();
  if (transporter) {
    const fromAddr = process.env.SMTP_FROM || process.env.GMAIL_USER || process.env.SMTP_USER;
    await transporter.sendMail({
      from: `"AKS MiniMart" <${fromAddr}>`,
      to,
      subject,
      html,
    });
    return { delivered: 'smtp' };
  }

  // Open-source Ethereal Email fallback (zero-config SMTP inbox preview when Gmail/SMTP env vars are not set)
  let previewUrl = null;
  try {
    if (!cachedEtherealAccount) {
      cachedEtherealAccount = await nodemailer.createTestAccount();
    }
    const ethTransporter = nodemailer.createTransport({
      host: cachedEtherealAccount.smtp.host,
      port: cachedEtherealAccount.smtp.port,
      secure: cachedEtherealAccount.smtp.secure,
      auth: {
        user: cachedEtherealAccount.user,
        pass: cachedEtherealAccount.pass,
      },
    });
    const info = await ethTransporter.sendMail({
      from: '"AKS MiniMart" <no-reply@aksminimart.local>',
      to,
      subject,
      html,
    });
    previewUrl = nodemailer.getTestMessageUrl(info) || null;
  } catch (err) {
    console.warn('[AKS Mailer] Ethereal fallback unavailable:', err.message);
  }

  devOutbox.unshift({
    to,
    subject,
    otp,
    purposeLabel,
    preview_url: previewUrl,
    sent_at: new Date().toISOString(),
  });
  if (devOutbox.length > 30) devOutbox.pop();

  return {
    delivered: previewUrl ? 'ethereal' : 'dev_outbox',
    preview_url: previewUrl,
    dev_otp: otp,
  };
}

function getDevOutbox() {
  return devOutbox;
}

module.exports = { sendOtpEmail, getDevOutbox, isEmailConfigured };
