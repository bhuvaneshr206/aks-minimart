const nodemailer = require('nodemailer');

const devOutbox = [];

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

  // Local dev fallback (when no Gmail/SMTP credentials are configured)
  devOutbox.unshift({
    to,
    subject,
    otp,
    purposeLabel,
    sent_at: new Date().toISOString(),
  });
  if (devOutbox.length > 30) devOutbox.pop();
  console.log(`[AKS Mailer Dev] To: ${to} | Subject: ${subject} | OTP: ${otp}`);
  return {
    delivered: 'dev_outbox',
    dev_otp: process.env.NODE_ENV === 'production' ? undefined : otp,
  };
}

function getDevOutbox() {
  return process.env.NODE_ENV === 'production' ? [] : devOutbox;
}

module.exports = { sendOtpEmail, getDevOutbox, isEmailConfigured };
