import { auth, clerkClient } from "@clerk/nextjs";
import { NextRequest, NextResponse } from "next/server";
import { createHash, createHmac, randomBytes, randomUUID } from "crypto";
import { isIP } from "net";
import prisma from "@/lib/prismadb";

export const runtime = "nodejs";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const IP_LIMIT = 3;
const DAILY_LIMIT = 30;
const REMEMBER_SECONDS = 72 * 60 * 60;
const COOKIE_NAME = "guest_remember";

function hashToken(token: string) {
    return createHash("sha256").update(token).digest("hex");
}

function ticketResponse(ticket: string, rememberToken: string, dev: boolean) {
    const response = NextResponse.json({ token: ticket }, { headers: noStore });
    response.cookies.set(COOKIE_NAME, rememberToken, {
        httpOnly: true,
        secure: !dev,
        sameSite: "strict",
        path: "/api/guest",
        maxAge: REMEMBER_SECONDS,
    });
    return response;
}

function resetRememberCookie(dev: boolean) {
    const response = fail("Guest account is no longer available. Click again to start a new guest account.", 410);
    response.cookies.set(COOKIE_NAME, "", {
        httpOnly: true, secure: !dev, sameSite: "strict",
        path: "/api/guest", maxAge: 0,
    });
    return response;
}
const noStore = { "Cache-Control": "no-store" };

class RateLimited extends Error {}

function fail(error: string, status: number) {
    return NextResponse.json({ error }, { status, headers: noStore });
}

async function consumeGuestQuota(ipKey: string, returning = false) {
    const prefix = returning ? "return" : "create";
    const ipLimit = returning ? 20 : IP_LIMIT;
    const dailyLimit = returning ? 300 : DAILY_LIMIT;
    const now = Date.now();
    const hourStart = Math.floor(now / HOUR) * HOUR;
    const dayStart = Math.floor(now / DAY) * DAY;

    // One transaction: denied attempts do not consume either quota.
    await prisma.$transaction(async (tx) => {
        const ipBucket = await tx.guestLoginLimit.upsert({
            where: { key: `${returning ? prefix + ":" : ""}ip:${ipKey}:${hourStart}` },
            create: {
                key: `${returning ? prefix + ":" : ""}ip:${ipKey}:${hourStart}`,
                count: 1,
                expiresAt: new Date(hourStart + HOUR),
            },
            update: { count: { increment: 1 } },
        });
        if (ipBucket.count > ipLimit) throw new RateLimited();

        const globalBucket = await tx.guestLoginLimit.upsert({
            where: { key: `${returning ? prefix + ":" : ""}global:${dayStart}` },
            create: {
                key: `${returning ? prefix + ":" : ""}global:${dayStart}`,
                count: 1,
                expiresAt: new Date(dayStart + DAY),
            },
            update: { count: { increment: 1 } },
        });
        if (globalBucket.count > dailyLimit) throw new RateLimited();
    });

    // Expired quotas can be removed safely; keep a buffer for in-flight requests.
    await prisma.guestLoginLimit.deleteMany({
        where: { expiresAt: { lt: new Date(now - DAY) } },
    }).catch(() => console.warn("[GUEST_QUOTA_CLEANUP_FAILED]"));
}

export async function POST(request: NextRequest) {
    const dev = process.env.NODE_ENV === "development";
    if (!dev && process.env.GUEST_LOGIN_ENABLED !== "true") {
        return fail("Guest login is currently unavailable", 403);
    }

    if (dev && request.headers.get("origin") !== request.nextUrl.origin) {
        return fail("Invalid request origin", 403);
    }

    // Check the configured origin for browser CSRF protection. This is not
    // bot authentication. Trust the IP header only on Vercel.
    if (!dev) {
        const allowedOrigin = process.env.GUEST_LOGIN_ORIGIN;
        if (!allowedOrigin || process.env.VERCEL !== "1") {
            return fail("Guest login is not configured", 503);
        }
        if (request.headers.get("origin") !== allowedOrigin) {
            return fail("Invalid request origin", 403);
        }
    }

    const secret = process.env.GUEST_LOGIN_RATE_SECRET;
    const rawIp = dev ? "127.0.0.1" :
        request.headers.get("x-forwarded-for")?.trim();
    if (!rawIp || !isIP(rawIp) || !secret || secret.length < 32) {
        return fail("Guest login is not configured", 503);
    }
    const ipKey = createHmac("sha256", secret).update(rawIp).digest("hex");

    const { userId } = auth();

    if (userId) {
        return NextResponse.json(
            { error: "Already signed in" },
            { status: 400 }
        );
    }

    let guestId: string | undefined;

    try {
        const savedToken = request.cookies.get(COOKIE_NAME)?.value;

        if (savedToken && /^[a-f0-9]{64}$/.test(savedToken)) {
            const tokenHash = hashToken(savedToken);
            const remembered = await prisma.guestRemember.findUnique({
                where: { tokenHash },
                include: { user: { select: { isGuest: true } } },
            });

            if (remembered?.user.isGuest && remembered.expiresAt > new Date()) {
                await consumeGuestQuota(ipKey, true);
                // Do not let a recovery cookie grant access to a converted account.
                const clerkUser = await clerkClient.users.getUser(remembered.userId).catch((error: unknown) => {
                    if (typeof error === "object" && error !== null &&
                        "status" in error && error.status === 404) return null;
                    throw error;
                });
                if (!clerkUser) return resetRememberCookie(dev);
                if (clerkUser.passwordEnabled ||
                    clerkUser.emailAddresses.length !== 1 ||
                    clerkUser.emailAddresses[0].emailAddress !== remembered.originalEmail ||
                    clerkUser.externalAccounts.length !== 0) {
                    return resetRememberCookie(dev);
                }

                const signInToken = await clerkClient.signInTokens.createSignInToken({
                    userId: remembered.userId,
                    expiresInSeconds: 60,
                });
                const renewed = await prisma.guestRemember.updateMany({
                    where: {
                        userId: remembered.userId,
                        tokenHash,
                        expiresAt: { gt: new Date() },
                        user: { isGuest: true },
                    },
                    data: { expiresAt: new Date(Date.now() + REMEMBER_SECONDS * 1000) },
                });
                if (renewed.count !== 1) return resetRememberCookie(dev);
                return ticketResponse(signInToken.token, savedToken, dev);
            }
        }

        await consumeGuestQuota(ipKey);
        const rememberToken = randomBytes(32).toString("hex");
        const guestCode = randomUUID().replace(/-/g, "").slice(0, 12);
        const username = `guest_${guestCode}`;
        const email = `${username}@example.com`;

        const guest = await clerkClient.users.createUser({
            username,
            emailAddress: [email],
            firstName: "Guest",
            skipPasswordRequirement: true,
        });

        guestId = guest.id;

        await prisma.user.create({
            data: {
                id: guest.id,
                name: "Guest",
                username,
                email,
                imageUrl: guest.imageUrl,
                bio: "Exploring X as a guest.",
                isCompleted: true,
                isGuest: true,
                guestRemember: {
                    create: {
                        tokenHash: hashToken(rememberToken),
                        originalEmail: email,
                        expiresAt: new Date(Date.now() + REMEMBER_SECONDS * 1000),
                    },
                },
            },
        });

        const signInToken =
            await clerkClient.signInTokens.createSignInToken({
                userId: guest.id,
                expiresInSeconds: 60,
            });

        return ticketResponse(signInToken.token, rememberToken, dev);
    } catch (error) {
        if (error instanceof RateLimited) {
            return fail("Guest login limit reached. Please try again later.", 429);
        }
        if (guestId) {
            await prisma.user.deleteMany({
                where: { id: guestId, isGuest: true },
            }).catch(() => console.error("[GUEST_DATABASE_CLEANUP_FAILED]"));

            await clerkClient.users.deleteUser(guestId)
                .catch(() => console.error("[GUEST_CLERK_CLEANUP_FAILED]"));
        }

        // Never log sign-in tokens or full authentication errors.
        console.error("[GUEST_LOGIN_ERROR]", error instanceof Error ? error.name : "Unknown error");

        return fail("Unable to create guest account", 500);
    }
}
