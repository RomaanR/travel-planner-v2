import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";

// Credentials come from the default AWS chain (the ECS task role in production).
const ses = new SESv2Client({ region: process.env.AWS_REGION ?? "us-east-2" });

type Email = {
  to:       string;
  subject:  string;
  text:     string;
  html?:    string;
  replyTo?: string;
};

/** Sends one email through Amazon SES v2 from EMAIL_FROM. Throws on failure — callers decide how to react. */
export async function sendEmail({ to, subject, text, html, replyTo }: Email): Promise<void> {
  const part = (Data: string) => ({ Data, Charset: "UTF-8" });
  await ses.send(
    new SendEmailCommand({
      FromEmailAddress: process.env.EMAIL_FROM ?? "support@travalbee.com",
      Destination:      { ToAddresses: [to] },
      ReplyToAddresses: replyTo ? [replyTo] : undefined,
      Content: {
        Simple: {
          Subject: part(subject),
          Body:    { Text: part(text), ...(html ? { Html: part(html) } : {}) },
        },
      },
    })
  );
}
