import type { Metadata } from "next";
import Link from "next/link";
import Navbar from "@/components/Navbar";
import BackButton from "@/components/BackButton";

export const metadata: Metadata = {
  title: "Cookie Policy",
};

export default function CookiePolicyPage() {
  return (
    <>
      <Navbar />
      <main className="min-h-screen bg-paper pt-28 pb-20 px-8 md:px-16">
        <div className="max-w-2xl mx-auto">
          <BackButton href="/" label="HOME" />
          <p className="micro-copy text-ink-light mb-4">Legal</p>
          <h1 className="font-serif italic text-5xl md:text-6xl text-ink leading-none mb-10">
            Cookie Policy
          </h1>
          <div className="w-12 h-px bg-burnt-orange mb-10" />

          <div className="space-y-8 font-sans text-sm text-ink-light leading-relaxed">
            <p>
              <strong className="text-ink">Last updated:</strong>{" "}
              December 16, 2026
            </p>

            <p>
              This Cookie Policy explains how TravalBee (&quot;we&quot;,
              &quot;us&quot;, or &quot;our&quot;) uses cookies and similar
              browser storage technologies when you visit our website. We keep
              this simple: we do not use advertising or tracking cookies.
            </p>

            <section>
              <h2 className="font-serif italic text-2xl text-ink mb-3">
                1. What Are Cookies?
              </h2>
              <p>
                Cookies are small text files placed on your device by a
                website. Similar technologies include browser{" "}
                <strong className="text-ink">localStorage</strong> and{" "}
                <strong className="text-ink">sessionStorage</strong>, which
                store data directly in your browser without sending it to a
                server. This policy covers all of these technologies.
              </p>
            </section>

            <section>
              <h2 className="font-serif italic text-2xl text-ink mb-3">
                2. What We Use &amp; Why
              </h2>

              <div className="space-y-6">
                <div className="border-l-2 border-burnt-orange pl-5">
                  <p className="font-sans font-semibold text-ink mb-1">
                    Authentication Cookies
                  </p>
                  <p className="mb-1">
                    <strong className="text-ink">Type:</strong> Strictly
                    necessary cookie &middot;{" "}
                    <strong className="text-ink">Duration:</strong> 10 minutes
                    to 30 days
                  </p>
                  <p>
                    When you sign in, we set secure, HttpOnly cookies on our own
                    site:
                  </p>
                  <ul className="list-disc pl-5 my-2 space-y-1">
                    <li>
                      <code className="bg-paper-dark px-1 py-0.5 text-xs">__Host-tb-id</code>{" "}
                      keeps you signed in. It holds a signed token with basic account
                      details, such as your account identifier and email address (up to
                      30 days).
                    </li>
                    <li>
                      <code className="bg-paper-dark px-1 py-0.5 text-xs">__Host-tb-rt</code>{" "}
                      renews your session without asking you to sign in again (up to 30
                      days).
                    </li>
                    <li>
                      <code className="bg-paper-dark px-1 py-0.5 text-xs">__Host-tb-oauth</code>{" "}
                      is set only when you sign in with Google, to complete that sign-in
                      safely (10 minutes).
                    </li>
                  </ul>
                  <p>
                    These cookies are essential for the service to function: without
                    them, we cannot associate your saved itineraries with your account.
                    They cannot be disabled while you are signed in. If you choose
                    Google sign-in, you also pass through our sign-in address
                    (auth.travalbee.com) and Google&apos;s pages, which may set their
                    own cookies to complete it.
                  </p>
                </div>

                <div className="border-l-2 border-ink/20 pl-5">
                  <p className="font-sans font-semibold text-ink mb-1">
                    Offline Itinerary Cache: localStorage
                  </p>
                  <p className="mb-1">
                    <strong className="text-ink">Type:</strong> Functional
                    storage
                  </p>
                  <p>
                    We store a local copy of your saved itineraries in your
                    browser&apos;s localStorage so that your archive remains
                    accessible when you are offline or your network connection
                    is interrupted. This data lives entirely on your device and
                    is never transmitted to third-party advertising networks. You
                    can clear it at any time by clearing your browser&apos;s
                    site data.
                  </p>
                </div>

                <div className="border-l-2 border-ink/20 pl-5">
                  <p className="font-sans font-semibold text-ink mb-1">
                    Language Preference: localStorage
                  </p>
                  <p className="mb-1">
                    <strong className="text-ink">Type:</strong> Functional
                    storage
                  </p>
                  <p>
                    If you choose a language for your itinerary, we remember your
                    choice in your browser&apos;s localStorage so it is already
                    selected next time. It stays on your device and holds no
                    personal information. You can clear it at any time by
                    clearing your browser&apos;s site data.
                  </p>
                </div>

                <div className="border-l-2 border-ink/20 pl-5">
                  <p className="font-sans font-semibold text-ink mb-1">
                    Welcome Tour Notice: localStorage
                  </p>
                  <p className="mb-1">
                    <strong className="text-ink">Type:</strong> Functional
                    storage
                  </p>
                  <p>
                    The first time you visit our home page we offer a short tour
                    video. We record in your browser&apos;s localStorage that the
                    offer has been shown, so we do not show it again. It holds no
                    personal information and stays on your device. You can clear
                    it at any time by clearing your browser&apos;s site data.
                  </p>
                </div>

                <div className="border-l-2 border-ink/20 pl-5">
                  <p className="font-sans font-semibold text-ink mb-1">
                    Itinerary Request Cache: sessionStorage
                  </p>
                  <p className="mb-1">
                    <strong className="text-ink">Type:</strong> Functional
                    storage
                  </p>
                  <p>
                    When you submit a curation request, your form preferences
                    (destination, dates, pace, etc.) are temporarily held in
                    sessionStorage so they can be passed to the results page
                    without a round-trip to our servers. This data is
                    automatically cleared when you close your browser tab.
                  </p>
                </div>

                <div className="border-l-2 border-ink/20 pl-5">
                  <p className="font-sans font-semibold text-ink mb-1">
                    Analytics
                  </p>
                  <p className="mb-1">
                    <strong className="text-ink">Type:</strong> Analytics
                    &middot;{" "}
                    <strong className="text-ink">Cookies set:</strong> None
                  </p>
                  <p>
                    We use a privacy-focused analytics tool to understand page traffic and
                    visitor counts. It is privacy-first by design:
                    it does not use cookies, does not fingerprint
                    devices, and does not track users across sites. Data is
                    aggregated and anonymised. It is fully compliant with GDPR
                    and CCPA without requiring a consent banner.
                  </p>
                </div>
              </div>
            </section>

            <section>
              <h2 className="font-serif italic text-2xl text-ink mb-3">
                3. What We Do Not Use
              </h2>
              <p className="mb-3">We explicitly do not use:</p>
              <ul className="list-disc pl-5 space-y-2">
                <li>Third-party advertising or retargeting cookies</li>
                <li>Social media tracking pixels (Facebook, TikTok, etc.)</li>
                <li>Cross-site behavioural tracking of any kind</li>
                <li>
                  Google Analytics, Hotjar, Mixpanel, or similar profiling
                  tools
                </li>
              </ul>
            </section>

            <section>
              <h2 className="font-serif italic text-2xl text-ink mb-3">
                4. Your Choices
              </h2>
              <p className="mb-3">
                Because we only use strictly necessary and functional storage,
                there is no advertising to opt out of. However, you have full
                control over your browser storage:
              </p>
              <ul className="list-disc pl-5 space-y-2">
                <li>
                  <strong className="text-ink">Clear local cache:</strong> In
                  your browser settings, navigate to Site Data or Storage and
                  clear data for{" "}
                  <code className="bg-paper-dark px-1 py-0.5 text-xs">
                    travalbee.com
                  </code>. This will remove the offline
                  itinerary cache and sign you out.
                </li>
                <li>
                  <strong className="text-ink">Sign out:</strong> Signing out
                  from your account page will clear your sign-in cookies.
                </li>
                <li>
                  <strong className="text-ink">Block cookies entirely:</strong>{" "}
                  You may configure your browser to block all cookies. Note
                  that doing so will prevent sign-in from working, as these
                  cookies are required for authentication.
                </li>
              </ul>
            </section>

            <section>
              <h2 className="font-serif italic text-2xl text-ink mb-3">
                5. Third-Party Links
              </h2>
              <p>
                Our itineraries may include affiliate links to third-party booking platforms.
                Clicking these links will take you to a third-party website
                governed by its own cookie and privacy policies. We have no
                control over cookies set by those platforms or any other external
                site.
              </p>
            </section>

            <section>
              <h2 className="font-serif italic text-2xl text-ink mb-3">
                6. Changes to This Policy
              </h2>
              <p>
                We may update this Cookie Policy if we introduce new
                technologies or change our practices. The &quot;Last
                updated&quot; date at the top reflects the most recent
                revision. We will not add tracking or advertising cookies
                without updating this policy and, where required by law,
                seeking your consent.
              </p>
            </section>

            <section>
              <h2 className="font-serif italic text-2xl text-ink mb-3">
                7. Contact
              </h2>
              <p>
                If you have any questions about this Cookie Policy, email us
                at{" "}
                <a
                  href="mailto:contact@opsisx.com"
                  className="text-emerald-accent hover:text-ink transition-colors"
                >
                  contact@opsisx.com
                </a>
              </p>
            </section>
          </div>

          <div className="mt-16 pt-8 border-t border-ink/5 flex flex-wrap gap-6">
            <Link
              href="/privacy"
              className="micro-copy text-ink-light hover:text-ink transition-colors"
            >
              &larr; Privacy Policy
            </Link>
            <Link
              href="/"
              className="micro-copy text-ink-light hover:text-ink transition-colors"
            >
              Back to TravalBee
            </Link>
          </div>
        </div>
      </main>
    </>
  );
}
