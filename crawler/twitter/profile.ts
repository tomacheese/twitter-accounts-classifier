import type {
  TweetApiUtils,
  TwitterApiUtilsResponse,
  UserApiUtils,
  UserApiUtilsData,
} from 'twitter-openapi-typescript'
import { convertUserTweetsAndRepliesResponse, toRawUserResult } from './timeline'
import type { AccountProfileInput } from '../db/account-repository'
import type { TweetInput } from '../db/tweet-repository'
import {
  toAccountProfileInput,
  toTweetInput,
  type RawTweetResult,
  type RawUserResult,
} from 'twitter-client'

export interface UserApiLike {
  getUserByRestId(param: { userId: string }): Promise<{ data: RawUserResult }>
  getUserByScreenName(param: { screenName: string }): Promise<{ data: RawUserResult }>
  getUserTweetsAndReplies(param: { userId: string; count?: number }): Promise<{
    data: { data: RawTweetResult[] }
  }>
}

export async function fetchAccountProfile(
  client: UserApiLike,
  userId: string,
): Promise<AccountProfileInput> {
  const response = await client.getUserByRestId({ userId })
  return toAccountProfileInput(response.data)
}

export interface RecentTweetsResult {
  tweets: TweetInput[]
  /**
   * レスポンスに含まれる全ツイート投稿者のプロフィール (会話コンテキスト経由の他ユーザーなど)。
   * 追加の API 呼び出しは発生しない。
   */
  authors: AccountProfileInput[]
}

export async function fetchRecentTweets(
  client: UserApiLike,
  userId: string,
  limit: number,
): Promise<RecentTweetsResult> {
  const response = await client.getUserTweetsAndReplies({ userId, count: limit })
  // レスポンスが非空にもかかわらず requested user 本人の tweet/reply が 1 件も解釈できない場合は、
  // reply-thread context tweet だけで埋まった誤取得の疑いが強く、
  // 空の recent timeline (本来の 0 件) と区別せず success 扱いにすると誤った状態が DB に確定してしまう。
  if (
    response.data.data.length > 0 &&
    !response.data.data.some((raw) => raw.user.restId === userId)
  ) {
    throw new Error(
      `fetchRecentTweets: getUserTweetsAndReplies returned ${response.data.data.length} tweet(s) for user ${userId} but none authored by the requested user`,
    )
  }
  return {
    tweets: response.data.data.map((raw) =>
      toTweetInput(raw, { source: 'profile', viewerAccountId: userId }),
    ),
    authors: response.data.data.map((raw) => toAccountProfileInput(raw.user)),
  }
}

/**
 * 実際の `getUserByRestId` レスポンスを `{ data: RawUserResult }` に変換する。
 * 変換ロジックを重複させないよう `./timeline` の `toRawUserResult` を再利用する。
 * `UserApiUtilsData.user` は `TweetApiUtilsData.user` と異なり `i.User | undefined` であり、
 * 停止・削除済みアカウントを検索対象にし得るため、
 * 明示的に throw している。
 * @param response - `getUserByRestId`・`getUserByScreenName` の保留中レスポンス
 * @returns 変換後のユーザーペイロード
 * @throws 検索結果がユーザーなしだった場合。例: 停止・削除済みアカウント
 */
async function convertUserResponse(
  response: Promise<TwitterApiUtilsResponse<UserApiUtilsData>>,
): Promise<{ data: RawUserResult }> {
  const result = await response
  if (!result.data.user) {
    throw new Error('User not found')
  }
  return { data: toRawUserResult(result.data.user) }
}

/**
 * ユーザー API (`getUserApi()`) とツイート API (`getTweetApi()`) を `UserApiLike` にラップする。
 * `getUserByRestId` は `TwitterApiUtilsResponse<UserApiUtilsData>` を返すため、
 * {@link convertUserResponse} で変換する。
 * `getUserTweetsAndReplies` は timeline・tweet-detail 系エンドポイントと同じ、
 * `TwitterApiUtilsResponse<TimelineApiUtilsResponse<TweetApiUtilsData>>` 形状を返すが、
 * 返信スレッドの文脈として親ツイートを module 化し、本人の実際の返信を `replies` に格納するため、
 * `./timeline` の `convertUserTweetsAndRepliesResponse` で `replies` も展開してから変換する。
 * @param userApi - 実際のユーザー API (例: `TwitterOpenApiClient.getUserApi()`)
 * @param tweetApi - 実際のツイート API (例: `TwitterOpenApiClient.getTweetApi()`)
 * @returns {@link fetchAccountProfile}・{@link fetchRecentTweets} で使う `UserApiLike`
 */
export function createUserApiLike(userApi: UserApiUtils, tweetApi: TweetApiUtils): UserApiLike {
  return {
    // 非推奨 (ブラウザ以外からは 403 になるとされる) だが、ID からユーザーを引く非推奨でない代替 API が無い。
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    getUserByRestId: (param) => convertUserResponse(userApi.getUserByRestId(param)),
    getUserByScreenName: (param) => convertUserResponse(userApi.getUserByScreenName(param)),
    getUserTweetsAndReplies: (param) =>
      convertUserTweetsAndRepliesResponse(tweetApi.getUserTweetsAndReplies(param)),
  }
}
