defmodule ChatService.Conversations.RowCopies do
  @moduledoc """
  One conversation can have more than one row in a user's partition.

  `updated_at` is part of the key of the conversations table, so every
  rewrite of a conversation row is a read, a delete of the old key and an
  insert of a new one. Two rewrites that overlap (a new message and marking
  the chat read, or two messages at once) can both read the same old row and
  each write one back, which leaves two rows for the same conversation. It
  happened in production: Anthony's representative account had three rows
  for one chat, and deleting the chat hid only the newest, so an older copy
  took its place in the list (Dec 31 2026).

  The newest row is the conversation. Every older row is a stale copy: it is
  never shown, never counted, and it is removed whenever that conversation is
  written again.
  """

  @doc """
  Keep only the newest row of each conversation, in newest first order.
  """
  def newest_per_conversation(rows) when is_list(rows) do
    rows
    |> sort_newest_first()
    |> Enum.uniq_by(&key/1)
  end

  @doc """
  The rows of one conversation as `{newest, stale}`: `newest` is nil when the
  conversation has no row, `stale` lists the older copies, newest first.
  """
  def split(rows, conversation_id) when is_list(rows) do
    wanted = to_string(conversation_id)

    rows
    |> Enum.filter(fn row -> key(row) == wanted end)
    |> sort_newest_first()
    |> case do
      [] -> {nil, []}
      [newest | stale] -> {newest, stale}
    end
  end

  defp key(row), do: to_string(row["conversation_id"])

  # Cassandra already returns the partition newest first (the clustering
  # order is updated_at DESC); sorting again keeps this correct for any
  # caller that hands rows in another order. The sort is stable.
  defp sort_newest_first(rows) do
    Enum.sort_by(rows, fn row -> row["updated_at"] end, &newer_or_same?/2)
  end

  defp newer_or_same?(%DateTime{} = a, %DateTime{} = b), do: DateTime.compare(a, b) != :lt
  defp newer_or_same?(nil, _b), do: false
  defp newer_or_same?(_a, nil), do: true
  defp newer_or_same?(a, b), do: a >= b
end
