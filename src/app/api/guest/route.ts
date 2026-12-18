import { auth, clerkClient } from "@clerk/nextjs";
import { NextResponse } from "next/server";
import { randomUUID } from "crypto";
import prisma from "@/lib/prismadb";

export async function POST() {
    // Keep guest registration local until rate limiting is added.
    if (process.env.NODE_ENV !== "development") {
        return NextResponse.json(
            { error: "Guest login is currently unavailable" },
            { status: 403 }
        );
    }

    const { userId } = auth();

    if (userId) {
        return NextResponse.json(
            { error: "Already signed in" },
            { status: 400 }
        );
    }

    let guestId: string | undefined;

    try {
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
            },
        });

        const signInToken =
            await clerkClient.signInTokens.createSignInToken({
                userId: guest.id,
                expiresInSeconds: 60,
            });

        return NextResponse.json({
            token: signInToken.token,
        });
    } catch (error) {
        if (guestId) {
            await prisma.user.deleteMany({
                where: { id: guestId },
            }).catch(console.error);

            await clerkClient.users.deleteUser(guestId)
                .catch(console.error);
        }

        console.error("[GUEST_LOGIN_ERROR]", error);

        return NextResponse.json(
            { error: "Unable to create guest account" },
            { status: 500 }
        );
    }
}