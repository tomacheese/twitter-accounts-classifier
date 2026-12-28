import { describe, expect, it, vi } from 'vitest'
import type {
  TweetApiUtils,
  TweetApiUtilsData,
  TwitterApiUtilsResponse,
  UserApiUtils,
  UserApiUtilsData,
} from 'twitter-openapi-typescript'
import { createTweetApiLike, toRawUserResult } from './timeline'
import { createUserApiLike } from './profile'

type RealUser = TweetApiUtilsData['user']
type RealTweet = TweetApiUtilsData['tweet']

function makeRealUser(
  overrides: Partial<RealUser['legacy']> = {},
  verifiedType?: string,
  avatar?: { imageUrl: string },
): RealUser {
  return {
    typename: 'User',
    id: 'u1',
    restId: 'u1',
    isBlueVerified: false,
    profileImageShape: 'Circle',
    avatar,
    legacy: {
      screenName: 'someone',
      name: 'Someone',
      description: 'bio',
      followersCount: 10,
      friendsCount: 5,
      statusesCount: 100,
      createdAt: 'Wed Jan 01 00:00:00 +0000 2020',
      ...overrides,
    },
    verification: verifiedType ? { verified: true, verifiedType } : undefined,
  } as RealUser
}

function makeRealTweet(overrides: Partial<TweetApiUtilsData> = {}): TweetApiUtilsData {
  return {
    raw: {} as never,
    replies: [],
    tweet: {
      restId: 't1',
      legacy: {
        fullText: 'hello',
        createdAt: 'Wed Jan 01 00:00:00 +0000 2020',
        retweetCount: 0,
        favoriteCount: 0,
        replyCount: 0,
        quoteCount: 0,
      },
    } as RealTweet,
    user: makeRealUser(),
    ...overrides,
  }
}

function makeTimelineResponse(
  data: TweetApiUtilsData[],
): Promise<
  TwitterApiUtilsResponse<{ data: TweetApiUtilsData[]; cursor: { bottom?: { value: string } } }>
> {
  return Promise.resolve({ raw: {} as never, header: {} as never, data: { data, cursor: {} } })
}

describe('toRawUserResult', () => {
  it('derives verifiedType from user.verification?.verifiedType', () => {
    const verified = toRawUserResult(makeRealUser({}, 'Business'))
    expect(verified.verifiedType).toBe('Business')

    const unverified = toRawUserResult(makeRealUser())
    expect(unverified.verifiedType).toBeNull()
  })

  it('prefers user.avatar.imageUrl over user.legacy.profileImageUrlHttps when both are present', () => {
    const result = toRawUserResult(
      makeRealUser(
        { profileImageUrlHttps: 'https://pbs.twimg.com/legacy/example/avatar.jpg' },
        undefined,
        { imageUrl: 'https://pbs.twimg.com/avatar/example/avatar.jpg' },
      ),
    )
    expect(result.legacy.profileImageUrlHttps).toBe(
      'https://pbs.twimg.com/avatar/example/avatar.jpg',
    )
  })

  it('falls back to user.legacy.profileImageUrlHttps when user.avatar is absent', () => {
    const result = toRawUserResult(
      makeRealUser({ profileImageUrlHttps: 'https://pbs.twimg.com/legacy/example/avatar.jpg' }),
    )
    expect(result.legacy.profileImageUrlHttps).toBe(
      'https://pbs.twimg.com/legacy/example/avatar.jpg',
    )
  })

  it('is null when both user.avatar and user.legacy.profileImageUrlHttps are absent', () => {
    const result = toRawUserResult(makeRealUser())
    expect(result.legacy.profileImageUrlHttps).toBeNull()
  })

  it('reads the counts from relationshipCounts and tweetCounts when user.legacy is absent', () => {
    const result = toRawUserResult({
      ...makeRealUser(),
      legacy: undefined,
      relationshipCounts: { followers: 7, following: 3 },
      tweetCounts: { tweets: 42, mediaTweets: 1 },
    })
    expect(result.legacy).toMatchObject({
      followersCount: 7,
      friendsCount: 3,
      statusesCount: 42,
      description: null,
    })
  })

  it('throws instead of reporting zero when no counts are available', () => {
    expect(() => toRawUserResult({ ...makeRealUser(), legacy: undefined })).toThrow(TypeError)
  })
})

describe('createTweetApiLike (real-shape adapter)', () => {
  it('drops a tombstoned entry (no legacy) instead of crashing', async () => {
    const tombstoned = makeRealTweet({ tweet: { restId: 't-tombstoned' } as RealTweet })
    const getHomeTimeline = vi
      .fn()
      .mockReturnValue(makeTimelineResponse([tombstoned, makeRealTweet()]))
    const tweetApi: TweetApiUtils = { getHomeTimeline } as unknown as TweetApiUtils

    const adapter = createTweetApiLike(tweetApi)
    const result = await adapter.getHomeTimeline({ count: 20 })

    expect(result.data.data).toHaveLength(1)
    expect(result.data.data[0].restId).toBe('t1')
  })

  it('derives retweetedStatusIdStr from the retweeted entry, not a flat legacy field', async () => {
    const retweetOriginal = makeRealTweet({
      tweet: {
        restId: 'original1',
        legacy: { ...makeRealTweet().tweet.legacy, fullText: 'original' },
      } as RealTweet,
    })
    const retweetEntry = makeRealTweet({
      tweet: {
        restId: 't-retweet',
        legacy: { ...makeRealTweet().tweet.legacy, fullText: 'RT @x: original' },
      } as RealTweet,
      retweeted: retweetOriginal,
    })
    const getHomeTimeline = vi.fn().mockReturnValue(makeTimelineResponse([retweetEntry]))
    const tweetApi: TweetApiUtils = { getHomeTimeline } as unknown as TweetApiUtils

    const adapter = createTweetApiLike(tweetApi)
    const result = await adapter.getHomeTimeline({ count: 20 })

    expect(result.data.data[0].legacy.retweetedStatusIdStr).toBe('original1')
  })

  it('preserves source-user metadata on directly attached video media', async () => {
    const sourceAttributedVideo = makeRealTweet({
      tweet: {
        restId: 't-source-attributed',
        legacy: {
          ...makeRealTweet().tweet.legacy,
          extendedEntities: {
            media: [{ type: 'video', sourceUserIdStr: 'source-author' }],
          },
        },
      } as RealTweet,
    })
    const getHomeTimeline = vi.fn().mockReturnValue(makeTimelineResponse([sourceAttributedVideo]))
    const tweetApi: TweetApiUtils = { getHomeTimeline } as unknown as TweetApiUtils

    const adapter = createTweetApiLike(tweetApi)
    const result = await adapter.getHomeTimeline({ count: 20 })

    expect(result.data.data[0].legacy.extendedEntities?.media).toEqual([
      { type: 'video', sourceUserIdStr: 'source-author' },
    ])
  })
})

describe('createUserApiLike (real-shape adapter)', () => {
  it('throws when the user lookup returns no user (suspended/deleted account)', async () => {
    const getUserByRestId = vi.fn().mockResolvedValue({
      raw: {} as never,
      header: {} as never,
      data: { raw: {} as never, user: undefined } as UserApiUtilsData,
    } as TwitterApiUtilsResponse<UserApiUtilsData>)
    const userApi: UserApiUtils = { getUserByRestId } as unknown as UserApiUtils
    const tweetApi: TweetApiUtils = {} as unknown as TweetApiUtils

    const adapter = createUserApiLike(userApi, tweetApi)

    await expect(adapter.getUserByRestId({ userId: 'u1' })).rejects.toThrow('User not found')
  })

  it('surfaces the requested user reply nested in a reply-thread module, not just the foreign context tweet', async () => {
    const stranger = makeRealUser({ screenName: 'stranger' })
    stranger.restId = 'stranger1'
    stranger.id = 'stranger1'

    // getUserTweetsAndReplies は返信スレッドの文脈として親ツイートを module の代表エントリにするため、
    // module 直下の tweet/user は要求ユーザー本人とは限らず、本人の実際の返信は replies に入る。
    const ownReply = makeRealTweet({
      tweet: {
        restId: 'own-reply1',
        legacy: { ...makeRealTweet().tweet.legacy, fullText: 'own reply' },
      } as RealTweet,
    })
    const foreignParentTweet = makeRealTweet({
      tweet: {
        restId: 'parent1',
        legacy: { ...makeRealTweet().tweet.legacy, fullText: 'parent' },
      } as RealTweet,
      user: stranger,
      replies: [ownReply],
    })

    const getUserTweetsAndReplies = vi
      .fn()
      .mockReturnValue(makeTimelineResponse([foreignParentTweet]))
    const userApi: UserApiUtils = {} as unknown as UserApiUtils
    const tweetApi: TweetApiUtils = { getUserTweetsAndReplies } as unknown as TweetApiUtils

    const adapter = createUserApiLike(userApi, tweetApi)
    const result = await adapter.getUserTweetsAndReplies({ userId: 'u1', count: 20 })

    expect(result.data.data.map((t) => t.restId)).toEqual(
      expect.arrayContaining(['own-reply1', 'parent1']),
    )
    expect(result.data.data.find((t) => t.restId === 'own-reply1')?.user.restId).toBe('u1')
  })
})
