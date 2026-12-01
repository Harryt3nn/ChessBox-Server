/*apps/api/src/routers/user.ts*/

import { router, protectedProcedure } from "../trpc";

export const userRouter = router({
  // Explicit select: never return passwordHash.
  me: protectedProcedure.query(async ({ ctx }) => {
    return ctx.prisma.user.findUnique({
      where: { id: ctx.userId },
      select: {
        id: true,
        username: true,
        email: true,
        createdAt: true,
        lichessName: true,
        chesscomName: true,
      },
    });
  }),
});
